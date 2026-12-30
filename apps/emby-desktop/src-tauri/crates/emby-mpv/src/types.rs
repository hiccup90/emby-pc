//! Wire types shared with the React frontend.
//!
//! Field names and JSON casing are a hard contract: the frontend was written
//! against these exact names. `#[serde(rename_all = "camelCase")]` is applied
//! to every struct, so `position_seconds` becomes `positionSeconds` on the wire.

pub const STATUS_IDLE: &str = "idle";
pub const STATUS_LOADING: &str = "loading";
pub const STATUS_PLAYING: &str = "playing";
pub const STATUS_PAUSED: &str = "paused";
pub const STATUS_ENDED: &str = "ended";
pub const STATUS_ERROR: &str = "error";

pub const TRACK_AUDIO: &str = "audio";
pub const TRACK_SUBTITLE: &str = "subtitle";

/// Playback statistics read from mpv properties for the player's info panel.
#[derive(Debug, Clone, Default, PartialEq)]
#[cfg_attr(feature = "serde", derive(serde::Serialize, serde::Deserialize))]
#[cfg_attr(feature = "serde", serde(rename_all = "camelCase"))]
pub struct PlayerStats {
    /// Active hardware decoder ("d3d11va"); None when decoding in software.
    pub hwdec: Option<String>,
    /// Active video output ("gpu-next", "gpu").
    pub vo: Option<String>,
    pub pixel_format: Option<String>,
    pub video_codec: Option<String>,
    /// Display refresh rate reported by the OS.
    pub display_fps: Option<f64>,
    /// Measured video frame rate.
    pub video_fps: Option<f64>,
    /// Dropped frames (renderer + decoder).
    pub dropped_frames: Option<i64>,
    /// Video bitrate in bits/s.
    pub bitrate: Option<f64>,
}

/// Snapshot of the player state, pushed over a Tauri `Channel<PlayerSnapshot>`.
#[derive(Debug, Clone, PartialEq)]
#[cfg_attr(feature = "serde", derive(serde::Serialize, serde::Deserialize))]
#[cfg_attr(feature = "serde", serde(rename_all = "camelCase"))]
pub struct PlayerSnapshot {
    pub seq: u64,
    /// One of [`STATUS_IDLE`], [`STATUS_LOADING`], [`STATUS_PLAYING`],
    /// [`STATUS_PAUSED`], [`STATUS_ENDED`], [`STATUS_ERROR`].
    pub status: String,
    pub position_seconds: f64,
    pub duration_seconds: f64,
    /// 0..100 (matches mpv's default `volume` property range).
    pub volume: f64,
    pub muted: bool,
    /// Current playback speed (mpv `speed`; 1.0 is normal).
    #[cfg_attr(feature = "serde", serde(default = "speed_default"))]
    pub speed: f64,
    /// Selected audio track mapped to the Emby `MediaStream.Index`; `None` when
    /// there is no selected audio track or the mapping is unknown.
    #[cfg_attr(feature = "serde", serde(default))]
    pub audio_stream_index: Option<i64>,
    /// Selected subtitle track mapped to the Emby `MediaStream.Index`; `-1`
    /// means subtitles are off, `None` means the mapping is unknown.
    #[cfg_attr(feature = "serde", serde(default))]
    pub subtitle_stream_index: Option<i64>,
    /// mpv `sub-delay` in seconds.
    #[cfg_attr(feature = "serde", serde(default))]
    pub subtitle_delay: f64,
    /// mpv `audio-delay` in seconds.
    #[cfg_attr(feature = "serde", serde(default))]
    pub audio_delay: f64,
    pub buffering: bool,
    /// End of the demuxer's buffered range, in seconds from the start
    /// (mpv `demuxer-cache-time`). 0 when nothing is buffered ahead.
    pub buffered_seconds: f64,
    pub video_width: i64,
    pub video_height: i64,
    pub audio_tracks: Vec<PlayerTrack>,
    pub subtitle_tracks: Vec<PlayerTrack>,
    pub error: Option<String>,
}

impl Default for PlayerSnapshot {
    fn default() -> Self {
        Self {
            seq: 0,
            status: STATUS_IDLE.to_string(),
            position_seconds: 0.0,
            duration_seconds: 0.0,
            volume: 100.0,
            muted: false,
            speed: 1.0,
            audio_stream_index: None,
            subtitle_stream_index: Some(-1),
            subtitle_delay: 0.0,
            audio_delay: 0.0,
            buffering: false,
            buffered_seconds: 0.0,
            video_width: 0,
            video_height: 0,
            audio_tracks: Vec::new(),
            subtitle_tracks: Vec::new(),
            error: None,
        }
    }
}

/// One audio/subtitle track as exposed to the UI.
#[derive(Debug, Clone, PartialEq)]
#[cfg_attr(feature = "serde", derive(serde::Serialize, serde::Deserialize))]
#[cfg_attr(feature = "serde", serde(rename_all = "camelCase"))]
pub struct PlayerTrack {
    /// mpv track id (positive). `-1`/"no" means disabled.
    pub id: i64,
    /// `"audio"` or `"subtitle"`.
    pub r#type: String,
    pub title: String,
    pub lang: Option<String>,
    pub selected: bool,
    /// The track was added from an Emby external subtitle URL via `sub-add`
    /// (embedded tracks are opened by mpv itself).
    #[cfg_attr(feature = "serde", serde(default))]
    pub external: bool,
    #[cfg_attr(feature = "serde", serde(default))]
    pub forced: bool,
    /// Emby `MediaStream.Index` this track maps to (embedded: mpv `ff-index`;
    /// external: the index supplied in [`ExternalSubtitle`]), when known.
    #[cfg_attr(feature = "serde", serde(default))]
    pub emby_index: Option<i64>,
}

impl PlayerTrack {
    pub fn new(id: i64, kind: TrackKind, title: String, lang: Option<String>, selected: bool) -> Self {
        Self {
            id,
            r#type: kind.as_str().to_string(),
            title,
            lang,
            selected,
            external: false,
            forced: false,
            emby_index: None,
        }
    }
}

#[cfg(feature = "serde")]
fn speed_default() -> f64 {
    1.0
}

/// One external subtitle stream to add after the file loads.
#[derive(Debug, Clone, PartialEq)]
#[cfg_attr(feature = "serde", derive(serde::Serialize, serde::Deserialize))]
#[cfg_attr(feature = "serde", serde(rename_all = "camelCase"))]
pub struct ExternalSubtitle {
    pub url: String,
    #[cfg_attr(feature = "serde", serde(default))]
    pub title: Option<String>,
    #[cfg_attr(feature = "serde", serde(default))]
    pub lang: Option<String>,
    /// Emby `MediaStream.Index`; `None` leaves the track unmapped (`null`).
    #[cfg_attr(feature = "serde", serde(default))]
    pub emby_index: Option<i64>,
}

/// Geometry hand-off from the web UI (CSS pixels + device pixel ratio).
#[derive(Debug, Clone, Copy, PartialEq)]
#[cfg_attr(feature = "serde", derive(serde::Serialize, serde::Deserialize))]
#[cfg_attr(feature = "serde", serde(rename_all = "camelCase"))]
pub struct VideoSync {
    pub seq: u64,
    /// Whether the page and the controls overlay own this rectangle. It can stay
    /// true while the item's artwork is on screen and the video has not started.
    pub visible: bool,
    /// Whether the native video surface itself may show. The player clears it
    /// while loading so the page's artwork is visible; the overlay stays up
    /// (see [`Self::for_host`]).
    #[cfg_attr(feature = "serde", serde(default = "video_visible_default"))]
    pub video_visible: bool,
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
    pub dpr: f64,
}

impl VideoSync {
    pub fn hidden(seq: u64) -> Self {
        Self {
            seq,
            visible: false,
            video_visible: false,
            x: 0.0,
            y: 0.0,
            w: 0.0,
            h: 0.0,
            dpr: 1.0,
        }
    }

    /// The sync handed to the native video host: the surface only shows when
    /// both the page (`visible`) and the surface switch (`video_visible`) are on.
    pub fn for_host(self) -> Self {
        Self {
            visible: self.visible && self.video_visible,
            ..self
        }
    }
}

/// Older payloads (and the overlay's own fixtures) predate the surface switch
/// and always meant "show the video wherever the page is visible".
#[cfg(feature = "serde")]
fn video_visible_default() -> bool {
    true
}

/// `player_open` request.
#[derive(Debug, Clone, PartialEq)]
#[cfg_attr(feature = "serde", derive(serde::Serialize, serde::Deserialize))]
#[cfg_attr(feature = "serde", serde(rename_all = "camelCase"))]
pub struct OpenRequest {
    pub url: String,
    pub start_seconds: Option<f64>,
    /// External subtitle streams (`isExternal && url`) to add via `sub-add`.
    #[cfg_attr(feature = "serde", serde(default))]
    pub subtitles: Vec<ExternalSubtitle>,
    /// Session playback speed; `None` means normal speed (1.0).
    #[cfg_attr(feature = "serde", serde(default))]
    pub speed: Option<f64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TrackKind {
    Audio,
    Subtitle,
}

impl TrackKind {
    pub fn as_str(self) -> &'static str {
        match self {
            TrackKind::Audio => TRACK_AUDIO,
            TrackKind::Subtitle => TRACK_SUBTITLE,
        }
    }

    /// The one parser for both directions: the UI contract uses
    /// `"audio"`/`"subtitle"`, mpv reports subtitles as `"sub"`.
    pub fn parse(value: &str) -> Option<Self> {
        match value.trim() {
            TRACK_AUDIO => Some(TrackKind::Audio),
            TRACK_SUBTITLE | "sub" => Some(TrackKind::Subtitle),
            _ => None,
        }
    }

    /// mpv property used to select tracks (`aid` / `sid`).
    pub fn property(self) -> &'static str {
        match self {
            TrackKind::Audio => "aid",
            TrackKind::Subtitle => "sid",
        }
    }

    /// mpv property used for the audio/subtitle delay (`audio-delay`/`sub-delay`).
    pub fn delay_property(self) -> &'static str {
        match self {
            TrackKind::Audio => "audio-delay",
            TrackKind::Subtitle => "sub-delay",
        }
    }
}

/// Internal player state machine values.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PlayerStatus {
    Idle,
    Loading,
    Playing,
    Paused,
    Ended,
    Error,
}

impl PlayerStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            PlayerStatus::Idle => STATUS_IDLE,
            PlayerStatus::Loading => STATUS_LOADING,
            PlayerStatus::Playing => STATUS_PLAYING,
            PlayerStatus::Paused => STATUS_PAUSED,
            PlayerStatus::Ended => STATUS_ENDED,
            PlayerStatus::Error => STATUS_ERROR,
        }
    }
}

impl From<PlayerStatus> for String {
    fn from(status: PlayerStatus) -> Self {
        status.as_str().to_string()
    }
}

/// Commands delivered to the dedicated mpv thread over `std::sync::mpsc`.
#[derive(Debug)]
pub enum PlayerCommand {
    Open {
        url: String,
        start_seconds: Option<f64>,
        subtitles: Vec<ExternalSubtitle>,
        speed: Option<f64>,
        /// Set by `player_open` when its bounded wait expires. The worker
        /// checks it before `loadfile`, so a timed-out open cannot start
        /// playback after the UI has already shown a failure.
        cancel: Option<std::sync::Arc<std::sync::atomic::AtomicBool>>,
        /// Replies with the first snapshot published for this open, so
        /// `player_open` can return a `seq`-consistent loading state instead of
        /// racing the worker's property events.
        reply: Option<std::sync::mpsc::Sender<PlayerSnapshot>>,
    },
    SetPaused(bool),
    Seek {
        seconds: f64,
        exact: bool,
    },
    SetVolume(f64),
    SetMuted(bool),
    SetTrack {
        kind: TrackKind,
        id: i64,
    },
    SetSpeed(f64),
    SetDelay {
        kind: TrackKind,
        seconds: f64,
    },
    Stop,
    /// Ask the worker for the current mpv statistics.
    Stats(std::sync::mpsc::Sender<PlayerStats>),
    /// Quit mpv gracefully, then terminate the handle.
    Shutdown,
}
