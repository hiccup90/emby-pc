//! Tauri glue for the mpv kernel.
//!
//! Everything that can be tested lives in the `emby-mpv` crate; this module is
//! intentionally thin: it owns the `PlayerSession`, fans snapshots out to
//! `Channel`s, and exposes the command contract.

use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use emby_mpv::{
    MpvLibrary, MpvOption, OpenRequest, PlayerCommand, PlayerSession, PlayerSnapshot, PlayerStats,
    SessionConfig, SnapshotAssembler, SnapshotHub, SnapshotSink, TrackKind, VideoSync,
    SHUTDOWN_TIMEOUT, STATUS_IDLE,
};
use tauri::ipc::Channel;
use tauri::{Manager, State};

use crate::settings::{
    AppSettings, LoudnessNormalization, SettingsStore, SubtitleStyle, VideoQuality,
};
use crate::video_window::VideoHost;

/// Why a player command failed. The UI branches on this, never on the message:
/// the backend already knows which layer failed (host, libmpv, worker, input).
#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub enum PlayerErrorReason {
    /// No Win32 video host on this platform/build.
    Unavailable,
    /// libmpv could not be loaded, or the loaded one is unusable.
    Library,
    /// The application is shutting down and cannot serve the command.
    ShuttingDown,
    /// A command that needs an open stream found no mpv session/worker.
    NotStarted,
    /// The worker died between the session lookup and the send.
    WorkerGone,
    /// The worker did not confirm within the bounded wait.
    Timeout,
    /// Caller input is unusable (empty url, bad position, unknown track kind).
    InvalidInput,
    /// Anything else; `message` keeps the backend detail.
    Internal,
}

/// Structured failure for every player command, mirroring `EmbyCommandError`:
/// `reason` is the contract, `message` is diagnostic detail for the folded
/// "详情" line, not a sentence to show as-is.
#[derive(Clone, Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlayerCommandError {
    pub reason: PlayerErrorReason,
    pub message: String,
}

impl PlayerCommandError {
    pub fn new(reason: PlayerErrorReason, message: impl Into<String>) -> Self {
        Self {
            reason,
            message: message.into(),
        }
    }

    /// Wrap the backend detail with the layer that produced it.
    fn from_mpv(context: &str, error: emby_mpv::MpvError) -> Self {
        use emby_mpv::MpvError;
        let reason = match &error {
            MpvError::Unsupported(_) => PlayerErrorReason::Unavailable,
            MpvError::DllNotFound { .. }
            | MpvError::MissingSymbol { .. }
            | MpvError::IncompatibleApi { .. }
            | MpvError::NullHandle => PlayerErrorReason::Library,
            MpvError::NotStarted => PlayerErrorReason::NotStarted,
            MpvError::Api { .. } | MpvError::InteriorNul { .. } | MpvError::ThreadSpawn(_) => {
                PlayerErrorReason::Internal
            }
        };
        Self::new(reason, format!("{context}: {error}"))
    }
}

impl std::fmt::Display for PlayerCommandError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for PlayerCommandError {}

fn player_error(reason: PlayerErrorReason, message: impl Into<String>) -> PlayerCommandError {
    PlayerCommandError::new(reason, message)
}

/// `player_open` waits at most this long for the worker's loading snapshot.
const OPEN_REPLY_TIMEOUT: Duration = Duration::from_secs(2);
/// `player_stats` waits at most this long for the mpv worker. The info panel
/// polls this only while it is open; the bound exists so a stuck mpv cannot
/// hang the request, not as an expected latency.
const STATS_TIMEOUT: Duration = Duration::from_millis(800);

/// Everything that is fixed for the lifetime of one mpv session.
///
/// libmpv only accepts these options before `mpv_initialize()`, so a session
/// can never be reconfigured in place. Comparing against this key is what makes
/// a rebuild *explicit*: it happens where the configuration actually changed and
/// says why, instead of being silently triggered by the next unrelated open.
#[derive(Debug, Clone, PartialEq)]
struct SessionKey {
    /// Quality preset; maps to an mpv profile.
    quality: VideoQuality,
    /// Subtitle appearance injected into the initial options.
    subtitle_style: SubtitleStyle,
    /// Loudness normalization injected as the initial audio filter.
    loudness_normalization: LoudnessNormalization,
}

/// mpv options for the user's subtitle style, in a stable order. Only fields
/// the user actually set are produced: an all-`None` style adds nothing, so
/// the default session key stays identical to the pre-style one and no
/// rebuild is triggered. These options are placed before the user's
/// `mpv.conf`, which therefore still wins.
///
/// ASS handling: `sub-ass-override` is left at mpv's default `scale`, which
/// applies the style overrides selectively and non-destructively and keeps
/// ASS effects; only `force`/`strip` would break them. A background colour
/// needs a box behind the text; mpv's default `outline-and-shadow` uses
/// `sub-back-color` as the shadow colour, so `background-box` is switched on
/// only when a background colour is set (mpv 0.40 has no
/// `sub-border-style=background` value).
fn subtitle_style_options(style: &SubtitleStyle) -> Vec<MpvOption> {
    fn option(name: &str, value: String) -> MpvOption {
        MpvOption {
            name: name.to_string(),
            value,
        }
    }
    let number = |value: Option<f64>| {
        value
            .filter(|value| value.is_finite())
            .map(|value| format!("{value}"))
    };
    let color = |value: &Option<String>| {
        value
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(str::to_string)
    };
    let mut options = Vec::new();
    if let Some(value) = number(style.font_size) {
        options.push(option("sub-font-size", value));
    }
    if let Some(value) = color(&style.color) {
        options.push(option("sub-color", value));
    }
    if let Some(value) = number(style.border_size) {
        options.push(option("sub-border-size", value));
    }
    if let Some(value) = color(&style.background_color) {
        options.push(option("sub-back-color", value));
        options.push(option("sub-border-style", "background-box".to_string()));
    }
    if let Some(value) = number(style.position) {
        options.push(option("sub-pos", value));
    }
    options
}

/// mpv initial options for the selected loudness normalization. The filter is
/// placed before the user's `mpv.conf`, which can therefore still replace
/// `af`. It is part of the session key, so changing the setting recreates the
/// session the same way a quality or subtitle-style change does.
///
/// EBU R128 integrated loudness (`I`) is the target; `TP=-1.5` and `LRA=11`
/// match the filter's conservative defaults and keep peaks below clipping.
/// Off produces no options, so the default session key stays unchanged.
fn loudness_options(mode: LoudnessNormalization) -> Vec<MpvOption> {
    match mode.target_lufs() {
        Some(target) => vec![MpvOption {
            name: "af".to_string(),
            value: format!("lavfi=[loudnorm=I={target}:TP=-1.5:LRA=11]"),
        }],
        None => Vec::new(),
    }
}

#[derive(Debug, Clone, Copy)]
struct DesiredPlayback {
    volume: f64,
    muted: bool,
}

impl Default for DesiredPlayback {
    fn default() -> Self {
        Self {
            volume: 100.0,
            muted: false,
        }
    }
}

/// Forwards snapshots to the current `player_subscribe` channel. A new
/// subscription replaces this sink (see `PlayerService::subscribe`).
struct ChannelSink {
    channel: Channel<PlayerSnapshot>,
    alive: AtomicBool,
}

impl ChannelSink {
    fn new(channel: Channel<PlayerSnapshot>) -> Self {
        Self {
            channel,
            alive: AtomicBool::new(true),
        }
    }
}

impl SnapshotSink for ChannelSink {
    fn publish(&self, snapshot: PlayerSnapshot) {
        if !self.alive.load(Ordering::SeqCst) {
            return;
        }
        if self.channel.send(snapshot).is_err() {
            // The webview is gone (window close / reload). Stay silent for the
            // normal case and let SnapshotHub prune this sink.
            self.alive.store(false, Ordering::SeqCst);
        }
    }

    fn is_alive(&self) -> bool {
        self.alive.load(Ordering::SeqCst)
    }
}

pub struct PlayerService {
    hub: Arc<SnapshotHub>,
    host: Option<VideoHost>,
    session: Mutex<Option<PlayerSession>>,
    desired: Mutex<DesiredPlayback>,
    /// Most recent `VideoSync` the host accepted. Used to re-place the native
    /// child window after a window/monitor transition the page cannot observe
    /// reliably (fullscreen).
    last_sync: Mutex<Option<VideoSync>>,
    /// Set when a fullscreen toggle hid the video and a re-sync is owed.
    resync_pending: AtomicBool,
    shutdown_started: AtomicBool,
    /// Serializes open/stop/rebuild transitions without holding the session
    /// mutex through callbacks or bounded worker shutdown.
    session_transition: Mutex<()>,
    /// `Some` only when `EMBY_MPV_LOG` was set at startup.
    log_path: Option<PathBuf>,
    /// App config directory; holds the optional user `mpv.conf`.
    config_dir: Option<PathBuf>,
    /// Persisted quality/autoplay/page-size preferences (`settings.json`).
    settings: Option<SettingsStore>,
    /// Immutable configuration of the running mpv session. `None` means "no
    /// session"; a mismatch against the desired key retires it.
    session_key: Mutex<Option<SessionKey>>,
    /// Monotonic id for `open` calls. A timed-out open only sends `Stop` when
    /// no newer open has been issued, so it cannot kill the newer stream.
    open_generation: AtomicU64,
}

impl PlayerService {
    pub fn new(host: Option<VideoHost>, config_dir: Option<PathBuf>) -> Self {
        let settings = config_dir
            .as_ref()
            .map(|dir| SettingsStore::new(dir.clone()));
        Self {
            hub: Arc::new(SnapshotHub::new()),
            host,
            session: Mutex::new(None),
            desired: Mutex::new(DesiredPlayback::default()),
            last_sync: Mutex::new(None),
            resync_pending: AtomicBool::new(false),
            shutdown_started: AtomicBool::new(false),
            session_transition: Mutex::new(()),
            log_path: mpv_log_path(),
            config_dir,
            settings,
            session_key: Mutex::new(None),
            open_generation: AtomicU64::new(0),
        }
    }

    /// Current persisted settings. A missing file, unreadable file or broken
    /// JSON yields [`AppSettings::default`] (low-overhead preset), preserving
    /// the pre-settings playback behaviour.
    pub(crate) fn current_settings(&self) -> AppSettings {
        self.settings
            .as_ref()
            .map(SettingsStore::load)
            .unwrap_or_default()
    }

    /// Saves settings.
    ///
    /// mpv options are immutable after `mpv_initialize()`, so a quality change
    /// cannot be applied to a running session. Instead of "silently rebuild on
    /// the next unrelated `player_open`", the rebuild happens **here**, where
    /// the change actually happened, and is logged with its reason. The current
    /// playback is stopped by the rebuild; the UI reloads its snapshot and the
    /// user resumes from the same position.
    pub(crate) fn save_settings(&self, settings: AppSettings) -> Result<AppSettings, String> {
        let settings = settings.normalized();
        let store = self
            .settings
            .as_ref()
            .ok_or_else(|| "无法定位应用配置目录，设置未保存".to_string())?;
        store
            .save(&settings)
            .map_err(|err| format!("无法保存设置：{err}"))?;

        // Only the session-level part of the settings matters here. Page size
        // and autoplay are read per request and must not interrupt playback.
        let _transition = self.lock_transition();
        let options_changed = {
            let slot = self.lock_session();
            let live = self.lock_session_key().clone();
            slot.is_some()
                && live.is_some_and(|live| {
                    live.quality != settings.video_quality
                        || live.subtitle_style != settings.subtitle_style
                        || live.loudness_normalization != settings.loudness_normalization
                })
        };
        if options_changed {
            self.rebuild_session_locked(&format!(
                "player options changed (quality={:?}, subtitle style={:?}, loudness={:?})",
                settings.video_quality,
                settings.subtitle_style,
                settings.loudness_normalization
            ));
        }
        Ok(settings)
    }

    /// User overrides from `<config>/mpv.conf`. Read on every open so edits
    /// apply without restarting the app; a missing file or an unreadable one
    /// simply means "no overrides".
    fn user_options(&self) -> Vec<MpvOption> {
        let Some(directory) = self.config_dir.as_ref() else {
            return Vec::new();
        };
        let path = directory.join("mpv.conf");
        let text = match std::fs::read_to_string(&path) {
            Ok(text) => text,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Vec::new(),
            Err(err) => {
                eprintln!("[player] could not read {}: {err}", path.display());
                return Vec::new();
            }
        };
        let (options, warnings) = emby_mpv::parse_user_options(&text);
        for warning in warnings {
            eprintln!("[player] {}: {warning}", path.display());
        }
        if !options.is_empty() {
            eprintln!(
                "[player] applying {} option(s) from {}",
                options.len(),
                path.display()
            );
        }
        options
    }

    fn lock_last_sync(&self) -> MutexGuard<'_, Option<VideoSync>> {
        self.last_sync
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
    }

    fn lock_transition(&self) -> MutexGuard<'_, ()> {
        self.session_transition
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
    }

    fn lock_session(&self) -> MutexGuard<'_, Option<PlayerSession>> {
        self.session
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
    }

    fn lock_desired(&self) -> MutexGuard<'_, DesiredPlayback> {
        self.desired
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
    }

    fn lock_session_key(&self) -> MutexGuard<'_, Option<SessionKey>> {
        self.session_key
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
    }

    fn spawn_session(&self, key: SessionKey) -> Result<PlayerSession, PlayerCommandError> {
        let host = self
            .host
            .as_ref()
            .ok_or_else(|| {
                player_error(
                    PlayerErrorReason::Unavailable,
                    "player_open: native video host is unavailable (Windows-only embedding)",
                )
            })?;
        if self.hub.has_worker() {
            return Err(player_error(
                PlayerErrorReason::WorkerGone,
                "player_open: the previous mpv worker is still releasing the video host; retry shortly",
            ));
        }
        // DLL errors must be synchronous so `player_open` can show them.
        let library =
            MpvLibrary::load().map_err(|err| PlayerCommandError::from_mpv("player_open", err))?;
        library
            .check_api_version()
            .map_err(|err| PlayerCommandError::from_mpv("player_open", err))?;
        let desired = *self.lock_desired();
        let settings = self.current_settings();
        eprintln!("[player] creating mpv session (quality={:?})", key.quality);
        // Loudness filter and subtitle style first, then the user's mpv.conf:
        // later options win.
        let mut extra_options = loudness_options(key.loudness_normalization);
        extra_options.extend(subtitle_style_options(&settings.subtitle_style));
        extra_options.extend(self.user_options());
        let config = SessionConfig {
            host_hwnd: host.hwnd(),
            log_path: self.log_path.clone(),
            profile: key.quality.mpv_profile().map(str::to_string),
            extra_options,
            volume: desired.volume,
            muted: desired.muted,
        };
        let session = PlayerSession::spawn(library, config, Arc::clone(&self.hub))
            .map_err(|err| PlayerCommandError::from_mpv("player_open", err))?;
        *self.lock_session_key() = Some(key);
        Ok(session)
    }

    /// Retire the running mpv session so the next command creates one with the
    /// current settings. Called where the configuration changed (settings save)
    /// or where a request needs options the running session does not have.
    ///
    /// Returns whether a session was actually torn down.
    ///
    /// Blocking, but bounded by `SHUTDOWN_TIMEOUT` and short in practice (mpv
    /// normally terminates in tens of milliseconds). It is called from
    /// `save_settings`, so it must not run on a thread that owns a window —
    /// see the note in `settings_set` about making that command `(async)`.
    fn rebuild_session_locked(&self, reason: &str) -> bool {
        // Take the session out and release the lock *before* waiting: mpv's
        // shutdown is bounded but not instant, and holding the session mutex
        // across it would queue every control command behind a settings save.
        let running = {
            let mut session = self.lock_session();
            *self.lock_session_key() = None;
            session.take()
        };
        let Some(mut running) = running else {
            return false;
        };
        eprintln!("[player] recreating mpv session: {reason}");
        // Notify only after dropping the service session mutex; sinks may
        // synchronously perform work of their own.
        running.retire();
        if !running.shutdown(SHUTDOWN_TIMEOUT) {
            eprintln!(
                "[player] previous mpv session did not stop within {SHUTDOWN_TIMEOUT:?}; \
                 it is detached; its worker still reserves the video host"
            );
        }
        true
    }

    // ---- commands -----------------------------------------------------------

    pub fn open(&self, request: OpenRequest) -> Result<PlayerSnapshot, PlayerCommandError> {
        if self.shutdown_started.load(Ordering::SeqCst) {
            return Err(player_error(
                PlayerErrorReason::ShuttingDown,
                "player_open: the application is shutting down",
            ));
        }
        let url = request.url.trim().to_string();
        if url.is_empty() {
            return Err(player_error(
                PlayerErrorReason::InvalidInput,
                "player_open: empty url",
            ));
        }
        let start_seconds = request.start_seconds.filter(|s| s.is_finite() && *s > 0.0);
        // Read settings before taking the session lock so a slow disk cannot
        // block player controls; the quality preset only matters when spawning.
        let settings = self.current_settings();
        let key = SessionKey {
            quality: settings.video_quality,
            subtitle_style: settings.subtitle_style,
            loudness_normalization: settings.loudness_normalization,
        };
        let open_generation;
        let cancel = Arc::new(AtomicBool::new(false));

        let reply = {
            let _transition = self.lock_transition();
            // Generation order must match the serialized worker command order.
            open_generation = self.open_generation.fetch_add(1, Ordering::SeqCst) + 1;
            let mut session = self.lock_session();
            // Re-check under the session lock: `shutdown` may have completed
            // between the flag check above and here, and must not be raced by a
            // freshly spawned worker targeting a destroyed host window.
            if self.shutdown_started.load(Ordering::SeqCst) {
                return Err(player_error(
                    PlayerErrorReason::ShuttingDown,
                    "player_open: the application is shutting down",
                ));
            }
            // mpv options are fixed before `mpv_initialize()`, so a request that
            // needs different ones can only be served by a new session. The
            // change is logged by `spawn_session` above; nothing is rebuilt
            // when the key is unchanged.
            // The retire-and-respawn pair stays under the transition lock on
            // purpose: releasing it between the two would let a concurrent open
            // spawn a second worker for the same host window. This only runs on
            // a real configuration change, never on an ordinary open.
            if session.is_some() && self.lock_session_key().as_ref() != Some(&key) {
                let running = session.take();
                *self.lock_session_key() = None;
                drop(session);
                if let Some(mut running) = running {
                    // The callback is outside the session mutex. The transition
                    // mutex still excludes opens until the host is released.
                    running.retire();
                    eprintln!(
                        "[player] open: recreating the mpv session for the requested options"
                    );
                    if !running.shutdown(SHUTDOWN_TIMEOUT) {
                        eprintln!(
                            "[player] previous mpv session did not stop within \
                             {SHUTDOWN_TIMEOUT:?}; detaching it; its worker still reserves the video host"
                        );
                    }
                }
                session = self.lock_session();
            }
            if session.is_none() {
                *session = Some(self.spawn_session(key)?);
            }

            let (reply_tx, reply_rx) = std::sync::mpsc::channel();
            let send_result = session
                .as_ref()
                .expect("session exists after spawn")
                .send(PlayerCommand::Open {
                    url: url.clone(),
                    start_seconds,
                    subtitles: request.subtitles,
                    speed: request.speed,
                    cancel: Some(Arc::clone(&cancel)),
                    reply: Some(reply_tx),
                });
            if let Err(err) = send_result {
                eprintln!("[player] open: mpv thread is gone ({err}); dropping the session");
                let failed = session.take();
                *self.lock_session_key() = None;
                drop(session);
                if let Some(failed) = failed {
                    failed.retire();
                }
                return Err(player_error(
                    PlayerErrorReason::WorkerGone,
                    format!("player_open: mpv worker is not running ({err}); retry the open"),
                ));
            }
            reply_rx
        };

        // The worker publishes the post-reset loading snapshot and replies with
        // it; the bounded wait keeps the returned `seq` consistent with the
        // channel stream (this is not the UI thread).
        //
        // A timeout is a *failure*, never a fallback to `hub.latest()`: that
        // snapshot still describes the previous file, so the UI would show the
        // old title/duration as if the new one were ready to play.
        match reply.recv_timeout(OPEN_REPLY_TIMEOUT) {
            Ok(snapshot) => Ok(snapshot),
            Err(err) => {
                // The command is already queued. Mark it canceled so the
                // worker skips a late loadfile, and stop a load that already
                // started. Skip Stop when a newer open exists: that one owns
                // the session now.
                cancel.store(true, Ordering::SeqCst);
                // Take the session lock before comparing generations. A newer
                // open increments the generation and queues its Open under this
                // same lock; this order prevents A's late Stop from being
                // queued after B's Open and killing the newer stream.
                let session = self.lock_session();
                if self.open_generation.load(Ordering::SeqCst) == open_generation {
                    if let Some(active) = session.as_ref() {
                        if let Err(stop_err) = active.send(PlayerCommand::Stop) {
                            eprintln!("[player] open timeout: could not stop mpv: {stop_err}");
                        }
                    }
                }
                eprintln!("[player] open: no snapshot reply within {OPEN_REPLY_TIMEOUT:?}: {err}");
                Err(player_error(
                    PlayerErrorReason::Timeout,
                    format!(
                        "player_open: mpv did not confirm the stream within {} s ({}); retry the open",
                        OPEN_REPLY_TIMEOUT.as_secs(),
                        match err {
                            std::sync::mpsc::RecvTimeoutError::Timeout => "worker is busy",
                            std::sync::mpsc::RecvTimeoutError::Disconnected => "worker is gone",
                        }
                    ),
                ))
            }
        }
    }

    /// Play/pause. Unlike the "remember for later" preferences below, this only
    /// makes sense with a loaded stream, so it reports when there is none.
    pub fn set_paused(&self, paused: bool) -> Result<(), PlayerCommandError> {
        let session = self.lock_session();
        match session.as_ref() {
            Some(active) => active
                .send(PlayerCommand::SetPaused(paused))
                .map_err(|err| {
                    player_error(
                        PlayerErrorReason::WorkerGone,
                        format!("player_set_paused: mpv worker is not running ({err})"),
                    )
                })
                .map(|()| {
                    eprintln!("[player] set_paused({paused}) dispatched to mpv");
                }),
            None => Err(no_session_error("player_set_paused")),
        }
    }

    pub fn seek(&self, seconds: f64, exact: Option<bool>) -> Result<(), PlayerCommandError> {
        if !seconds.is_finite() {
            return Err(player_error(
                PlayerErrorReason::InvalidInput,
                format!("player_seek: invalid position {seconds}"),
            ));
        }
        self.dispatch(
            "player_seek",
            PlayerCommand::Seek {
                seconds: seconds.max(0.0),
                exact: exact.unwrap_or(true),
            },
        )
    }

    pub fn set_volume(&self, volume: f64) -> Result<(), PlayerCommandError> {
        let volume = if volume.is_finite() {
            volume.clamp(0.0, 100.0)
        } else {
            100.0
        };
        self.lock_desired().volume = volume;
        let session = self.lock_session();
        match session.as_ref() {
            Some(active) => active
                .send(PlayerCommand::SetVolume(volume))
                .map_err(|err| player_error(PlayerErrorReason::WorkerGone, err.to_string())),
            None => {
                // No mpv yet: remember it and reflect it in the snapshot.
                self.hub.update(|snapshot| snapshot.volume = volume);
                Ok(())
            }
        }
    }

    pub fn set_muted(&self, muted: bool) -> Result<(), PlayerCommandError> {
        self.lock_desired().muted = muted;
        let session = self.lock_session();
        match session.as_ref() {
            Some(active) => active
                .send(PlayerCommand::SetMuted(muted))
                .map_err(|err| player_error(PlayerErrorReason::WorkerGone, err.to_string())),
            None => {
                self.hub.update(|snapshot| snapshot.muted = muted);
                Ok(())
            }
        }
    }

    pub fn set_track(&self, kind: &str, id: i64) -> Result<(), PlayerCommandError> {
        let Some(kind) = TrackKind::parse(kind) else {
            return Err(player_error(
                PlayerErrorReason::InvalidInput,
                format!(
                    "player_set_track: unknown track kind {kind:?} (expected \"audio\" or \"subtitle\")"
                ),
            ));
        };
        self.dispatch("player_set_track", PlayerCommand::SetTrack { kind, id })
    }

    /// Change the session playback speed. Rejected outside 0.5..=3 so a
    /// malformed caller cannot put mpv into an unusable speed.
    pub fn set_speed(&self, speed: f64) -> Result<(), PlayerCommandError> {
        if !speed.is_finite() || !(emby_mpv::state::SPEED_MIN..=emby_mpv::state::SPEED_MAX).contains(&speed)
        {
            return Err(player_error(
                PlayerErrorReason::InvalidInput,
                format!(
                    "player_set_speed: speed {speed} is outside {}..={}",
                    emby_mpv::state::SPEED_MIN,
                    emby_mpv::state::SPEED_MAX
                ),
            ));
        }
        self.dispatch("player_set_speed", PlayerCommand::SetSpeed(speed))
    }

    /// Shift the audio or subtitle delay in seconds, within ±10 s.
    pub fn set_delay(&self, kind: &str, seconds: f64) -> Result<(), PlayerCommandError> {
        let kind = match kind.trim() {
            "subtitle" => TrackKind::Subtitle,
            "audio" => TrackKind::Audio,
            other => {
                return Err(player_error(
                    PlayerErrorReason::InvalidInput,
                    format!(
                        "player_set_delay: unknown kind {other:?} (expected \"subtitle\" or \"audio\")"
                    ),
                ))
            }
        };
        if !seconds.is_finite()
            || !(emby_mpv::state::DELAY_MIN..=emby_mpv::state::DELAY_MAX).contains(&seconds)
        {
            return Err(player_error(
                PlayerErrorReason::InvalidInput,
                format!(
                    "player_set_delay: delay {seconds} is outside {}..={}",
                    emby_mpv::state::DELAY_MIN,
                    emby_mpv::state::DELAY_MAX
                ),
            ));
        }
        self.dispatch(
            "player_set_delay",
            PlayerCommand::SetDelay { kind, seconds },
        )
    }

    pub fn stop(&self) -> Result<(), PlayerCommandError> {
        // The UI leaves the player page with `player_stop` (+ a hidden
        // `video_sync`), so the native window must go away even if the worker
        // is already gone or never started.
        self.hide_video();
        let _transition = self.lock_transition();
        let sent = self
            .lock_session()
            .as_ref()
            .is_some_and(|active| active.send(PlayerCommand::Stop).is_ok());
        // The idle shape is owned by the crate that also owns the state machine
        // (`SnapshotAssembler::idle_snapshot`), so this cannot drift from
        // `reset_to_idle` when a field is added. Only the desired volume/mute
        // are carried over: stopping must not make the bar jump to 100 %.
        if !sent {
            let desired = *self.lock_desired();
            let idle = SnapshotAssembler::idle_snapshot(desired.volume, desired.muted);
            self.hub.publish(idle);
        }
        Ok(())
    }

    /// Live mpv statistics; fails when no session exists yet.
    ///
    /// The 800 ms wait for mpv happens **after** the session lock is released:
    /// holding it across the wait queued every control command (play/pause,
    /// seek) behind the info panel's poll, which is what made the bar feel
    /// stuck while the panel was open. `Command::Stats` only needs the channel
    /// sender, so the lock is only held long enough to clone it.
    pub fn stats(&self) -> Result<PlayerStats, PlayerCommandError> {
        let sender = {
            let session = self.lock_session();
            match session.as_ref() {
                Some(active) => active.command_sender(),
                None => return Err(no_session_error("player_stats")),
            }
        };
        let (tx, rx) = std::sync::mpsc::channel();
        sender
            .send(PlayerCommand::Stats(tx))
            .map_err(|err| {
                player_error(
                    PlayerErrorReason::WorkerGone,
                    format!("player_stats: mpv worker is not running ({err})"),
                )
            })?;
        rx.recv_timeout(STATS_TIMEOUT)
            .map_err(|err| {
            player_error(
                PlayerErrorReason::Timeout,
                format!("player_stats: mpv did not answer within {STATS_TIMEOUT:?} ({err})"),
            )
        })
    }

    pub fn subscribe(&self, channel: Channel<PlayerSnapshot>) -> Result<(), PlayerCommandError> {
        // Subscribing is idempotent by design: the UI re-subscribes on every
        // visit to the player page and there is no unsubscribe command, so the
        // newest channel replaces all previous ones (and receives the current
        // snapshot immediately).
        self.hub.set_sink(Arc::new(ChannelSink::new(channel)));
        Ok(())
    }

    pub fn video_sync(&self, request: VideoSync) -> Result<(), PlayerCommandError> {
        match &self.host {
            Some(host) => {
                // `false` only means "stale seq" or "window destroyed"; not an
                // IPC error the UI needs to handle.
                // The overlay follows `visible`; only the surface honours
                // `video_visible`, which is cleared while loading artwork shows.
                if host.push_sync(request.for_host()) {
                    *self.lock_last_sync() = Some(request);
                }
                Ok(())
            }
            None => Err(player_error(
                PlayerErrorReason::Unavailable,
                "video_sync: native video host is unavailable on this platform",
            )),
        }
    }

    pub fn hide_video(&self) {
        if let Some(host) = &self.host {
            let _ = host.hide();
        }
    }

    /// Toggle borderless fullscreen with the surrounding window choreography.
    ///
    /// Order matters on Windows:
    /// 1. read the current state first (a blocking getter; it must not run
    ///    after the video was hidden, or a failure would leave a black page),
    /// 2. really hide the owned overlay window (a surviving owned top-level
    ///    window keeps a borderless window from being treated as fullscreen by
    ///    the DWM and ends up floating over the video),
    /// 3. hide the native child, toggle, and let `main`'s `Resized` handler
    ///    resume the overlay and re-place the child once the new client size
    ///    is known.
    pub fn toggle_fullscreen(
        &self,
        app: &tauri::AppHandle,
        window: &tauri::WebviewWindow,
    ) -> Result<bool, PlayerCommandError> {
        let was_fullscreen = window.is_fullscreen().map_err(|err| {
            player_error(
                PlayerErrorReason::Internal,
                format!("player_toggle_fullscreen: {err}"),
            )
        })?;
        let next = !was_fullscreen;

        crate::overlay::suspend(app);
        self.hide_video();
        // Set before the toggle: the window's `Resized` event can be delivered
        // while `set_fullscreen` is still running, and it is what consumes this
        // flag to re-place the video once the new client size exists.
        self.resync_pending.store(true, Ordering::SeqCst);

        if let Err(err) = window.set_fullscreen(next) {
            // The window did not change state, so the video must come back with
            // the rect it had: the `Resized` handler that usually consumes
            // `resync_pending` never runs (nothing was resized), and the hide
            // above already latched a newer seq than the last `VideoSync`. Push
            // that last sync again (seq 0 resets the host latch) before putting
            // the overlay back, or the native child stays SW_HIDE while audio
            // keeps playing.
            self.resync_video();
            crate::overlay::resume(app);
            return Err(player_error(
                PlayerErrorReason::Internal,
                format!("player_toggle_fullscreen: {err}"),
            ));
        }
        eprintln!("[player] fullscreen -> {next}");
        Ok(next)
    }

    /// Re-apply the last accepted `VideoSync` after a fullscreen transition.
    ///
    /// Called from the window's `Resized`/`Moved` handler once the new client
    /// size exists. Idempotent and cheap when nothing is owed. `seq` is pushed
    /// as `0` on purpose: `video_window` treats it as "the sender restarted its
    /// counter" and resets its latch, so this can never be rejected as stale
    /// after the synthetic hide sequence that `VideoHost::hide()` consumed.
    pub fn resync_video(&self) {
        if !self.resync_pending.swap(false, Ordering::SeqCst) {
            return;
        }
        let Some(mut sync) = *self.lock_last_sync() else {
            return;
        };
        let Some(host) = &self.host else {
            return;
        };
        sync.seq = 0;
        let posted = host.push_sync(sync.for_host());
        eprintln!("[player] video re-sync after fullscreen: posted={posted}");
    }

    /// Hide/show the OS cursor over the native video host. Must run on the
    /// main thread: `VideoHost` owns Win32 windows and their class cursors.
    pub fn set_cursor_hidden(&self, hidden: bool) {
        if let Some(host) = &self.host {
            host.set_cursor_hidden(hidden);
        }
    }

    /// Stop mpv (quit + join, 2 s timeout) and then destroy the host window.
    /// Must be called on the main thread. Idempotent.
    pub fn shutdown(&self) {
        if self.shutdown_started.swap(true, Ordering::SeqCst) {
            return;
        }
        let _transition = self.lock_transition();
        let session = {
            let mut slot = self.lock_session();
            let session = slot.take();
            *self.lock_session_key() = None;
            session
        };
        let mut clean = true;
        if let Some(mut session) = session {
            clean = session.shutdown(SHUTDOWN_TIMEOUT);
            if !clean {
                // The mpv thread is stuck in terminate_destroy; keep the host
                // window alive (parent of mpv's child) and let process exit
                // reclaim it instead of destroying it under a live mpv.
                eprintln!(
                    "[player] mpv did not stop within {:?}; leaving the video host window for process teardown",
                    SHUTDOWN_TIMEOUT
                );
            }
        }
        // A previous rebuild may already have detached a timed-out worker.
        // Its host lease outlives the session slot until terminate_destroy returns.
        if clean && !self.hub.has_worker() {
            if let Some(host) = &self.host {
                host.destroy();
            }
        }
        self.hub.update(|snapshot| {
            snapshot.status = STATUS_IDLE.to_string();
            snapshot.buffering = false;
        });
        // In-flight WM_APP+1 messages are harmless: VideoHost::push_sync and
        // the window procedure both check the destroyed flag / HWND validity.
    }

    /// Queue a command that is only meaningful for a loaded stream.
    ///
    /// One rule for every such command (seek, tracks, ...): no session is an
    /// error with the same wording, so the UI never gets `Ok(())` for a command
    /// that did nothing. The old split — `set_paused` errored while `seek` and
    /// `set_track` silently succeeded — is what made a dead session look alive.
    ///
    /// Volume/mute deliberately do *not* go through here: they are preferences
    /// that outlive a session (see `set_volume`/`set_muted`).
    fn dispatch(&self, command_name: &str, command: PlayerCommand) -> Result<(), PlayerCommandError> {
        let session = self.lock_session();
        match session.as_ref() {
            Some(active) => active
                .send(command)
                .map_err(|err| {
                    player_error(
                        PlayerErrorReason::WorkerGone,
                        format!("{command_name}: mpv worker is not running ({err})"),
                    )
                }),
            None => Err(no_session_error(command_name)),
        }
    }
}

/// One wording for "this command needs an open stream".
fn no_session_error(command_name: &str) -> PlayerCommandError {
    player_error(
        PlayerErrorReason::NotStarted,
        format!("{command_name}: no active mpv session (open a stream first)"),
    )
}

/// The libmpv file log is off unless `EMBY_MPV_LOG` is truthy at startup:
/// mpv logs stream URLs, and Emby stream URLs carry `api_key`.
fn mpv_log_path() -> Option<PathBuf> {
    let value = std::env::var(emby_mpv::options::LOG_ENV_VAR).ok();
    if !emby_mpv::options::log_enabled_from(value.as_deref()) {
        return None;
    }
    let mut directory = std::env::temp_dir();
    directory.push("emby-desktop");
    if let Err(err) = std::fs::create_dir_all(&directory) {
        eprintln!(
            "[player] could not create log directory {}: {err}",
            directory.display()
        );
    }
    let path = directory.join(format!("mpv-{}.log", std::process::id()));
    // The path is all we print; the file itself contains api_key-bearing URLs.
    eprintln!("[player] mpv file log enabled: {}", path.display());
    Some(path)
}

// ---- Tauri commands ----------------------------------------------------------
// Argument names are converted to camelCase by Tauri (`on_event` -> `onEvent`,
// `req` -> `req`, ...). Wire types serialize with `rename_all = "camelCase"`.

#[tauri::command]
pub fn video_sync(
    app: tauri::AppHandle,
    req: VideoSync,
    state: State<'_, PlayerService>,
) -> Result<(), PlayerCommandError> {
    // The host owns mpv's embedding; the overlay mirrors the same rectangle so
    // the transparent controls window can follow it. Feed the overlay even if
    // the host reports a stale seq / missing platform support: it has its own
    // latch and simply stays where it is.
    let result = state.video_sync(req);
    crate::overlay::on_video_sync(&app, req);
    result
}

// Runs on Tauri's thread pool: `open` waits (bounded, typically < 50 ms) for
// the mpv worker's loading snapshot and must not block the main thread.
#[tauri::command(async)]
pub fn player_open(
    req: OpenRequest,
    state: State<'_, PlayerService>,
) -> Result<PlayerSnapshot, PlayerCommandError> {
    state.open(req)
}

#[tauri::command]
pub fn player_set_paused(paused: bool, state: State<'_, PlayerService>) -> Result<(), PlayerCommandError> {
    state.set_paused(paused)
}

#[tauri::command]
pub fn player_seek(
    seconds: f64,
    exact: Option<bool>,
    state: State<'_, PlayerService>,
) -> Result<(), PlayerCommandError> {
    state.seek(seconds, exact)
}

#[tauri::command]
pub fn player_set_volume(volume: f64, state: State<'_, PlayerService>) -> Result<(), PlayerCommandError> {
    state.set_volume(volume)
}

#[tauri::command]
pub fn player_set_muted(muted: bool, state: State<'_, PlayerService>) -> Result<(), PlayerCommandError> {
    state.set_muted(muted)
}

#[tauri::command]
pub fn player_set_track(
    kind: String,
    id: i64,
    state: State<'_, PlayerService>,
) -> Result<(), PlayerCommandError> {
    state.set_track(&kind, id)
}

#[tauri::command]
pub fn player_set_speed(
    speed: f64,
    state: State<'_, PlayerService>,
) -> Result<(), PlayerCommandError> {
    state.set_speed(speed)
}

#[tauri::command]
pub fn player_set_delay(
    kind: String,
    seconds: f64,
    state: State<'_, PlayerService>,
) -> Result<(), PlayerCommandError> {
    state.set_delay(&kind, seconds)
}

#[tauri::command]
pub fn player_stop(state: State<'_, PlayerService>) -> Result<(), PlayerCommandError> {
    state.stop()
}

// Runs on Tauri's thread pool: the 800 ms bound on mpv's reply must never be
// paid on the main thread, which is shared with the webview and every window
// message (same reasoning as `player_open`).
#[tauri::command(async)]
pub fn player_stats(state: State<'_, PlayerService>) -> Result<PlayerStats, PlayerCommandError> {
    state.stats()
}

#[tauri::command]
pub fn player_toggle_fullscreen(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    state: State<'_, PlayerService>,
) -> Result<bool, PlayerCommandError> {
    state.toggle_fullscreen(&app, &window)
}

#[tauri::command]
pub fn player_subscribe(
    on_event: Channel<PlayerSnapshot>,
    state: State<'_, PlayerService>,
) -> Result<(), PlayerCommandError> {
    state.subscribe(on_event)
}

/// Hide/show the cursor together with the controls overlay. The page sends
/// this on every bar transition; the Win32 calls stay on the main thread.
///
/// A hide request is ignored when this process no longer owns the foreground:
/// the controls' 2.5s auto-hide timer can fire after the user switched to
/// another app, and hiding the class cursor then makes the pointer disappear
/// over the inactive player window.
#[tauri::command]
pub fn player_set_cursor_hidden(app: tauri::AppHandle, hidden: bool) -> Result<(), PlayerCommandError> {
    app.clone()
        .run_on_main_thread(move || {
            #[cfg(windows)]
            {
                if hidden && !crate::overlay::foreground_is_ours() {
                    return;
                }
            }
            if let Some(service) = app.try_state::<PlayerService>() {
                service.set_cursor_hidden(hidden);
            }
        })
        .map_err(|err| {
            player_error(
                PlayerErrorReason::Internal,
                format!("player_set_cursor_hidden: {err}"),
            )
        })
}

#[cfg(test)]
mod tests {
    use super::{loudness_options, subtitle_style_options};
    use crate::settings::{LoudnessNormalization, SubtitleStyle};

    fn pairs(style: &SubtitleStyle) -> Vec<(String, String)> {
        subtitle_style_options(style)
            .into_iter()
            .map(|option| (option.name, option.value))
            .collect()
    }

    #[test]
    fn empty_subtitle_style_adds_no_options_so_no_rebuild_is_triggered() {
        assert!(pairs(&SubtitleStyle::default()).is_empty());
    }

    #[test]
    fn subtitle_style_maps_only_set_fields_and_switches_to_a_background_box() {
        let style = SubtitleStyle {
            font_size: Some(48.0),
            color: Some("#FFFFFFFF".to_string()),
            border_size: Some(2.0),
            background_color: Some("#00000080".to_string()),
            position: Some(90.0),
        };
        assert_eq!(
            pairs(&style),
            vec![
                ("sub-font-size".to_string(), "48".to_string()),
                ("sub-color".to_string(), "#FFFFFFFF".to_string()),
                ("sub-border-size".to_string(), "2".to_string()),
                ("sub-back-color".to_string(), "#00000080".to_string()),
                ("sub-border-style".to_string(), "background-box".to_string()),
                ("sub-pos".to_string(), "90".to_string()),
            ]
        );

        let without_background = SubtitleStyle {
            background_color: None,
            ..style
        };
        let names: Vec<String> = pairs(&without_background).into_iter().map(|(name, _)| name).collect();
        assert!(!names.iter().any(|name| name == "sub-border-style"));
    }

    #[test]
    fn loudness_normalization_is_off_by_default_and_maps_targets_to_a_loudnorm_filter() {
        assert!(loudness_options(LoudnessNormalization::default()).is_empty());
        for (mode, target) in [
            (LoudnessNormalization::Minus16, "-16"),
            (LoudnessNormalization::Minus18, "-18"),
            (LoudnessNormalization::Minus20, "-20"),
        ] {
            let options = loudness_options(mode);
            assert_eq!(options.len(), 1);
            assert_eq!(options[0].name, "af");
            assert_eq!(
                options[0].value,
                format!("lavfi=[loudnorm=I={target}:TP=-1.5:LRA=11]")
            );
        }
    }
}
