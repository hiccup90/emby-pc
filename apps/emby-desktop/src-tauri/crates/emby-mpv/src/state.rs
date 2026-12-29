//! Pure state machine translating mpv property/event changes into
//! `PlayerSnapshot`s. No FFI here, so it is fully unit tested.

use crate::ffi::{self, MpvEventEndFile};
use crate::types::{PlayerSnapshot, PlayerStatus, PlayerTrack};

/// Highest `position` we trust before clamping to `duration`.
const POSITION_EPSILON: f64 = 0.05;
/// Ignore buffered-end jitter below this, so a cached stream does not publish
/// a snapshot for every 1 ms the demuxer advances.
const TIME_EPSILON: f64 = 0.25;

#[derive(Debug)]
pub struct SnapshotAssembler {
    status: PlayerStatus,
    paused: bool,
    position: f64,
    duration: f64,
    volume: f64,
    muted: bool,
    buffering: bool,
    /// End of the demuxer cache, in seconds from the file start.
    buffered: f64,
    video_width: i64,
    video_height: i64,
    audio_tracks: Vec<PlayerTrack>,
    subtitle_tracks: Vec<PlayerTrack>,
    error: Option<String>,
    pending_seek: Option<f64>,
    /// Assigned by loadfile, NOT by the next START_FILE: the worker can issue
    /// several replacements before reading even the first one's events.
    entry_id: Option<i64>,
    // A playlist redirect can start on any one of the inserted entries.
    pending_starts: Option<std::ops::RangeInclusive<i64>>,
    dirty: bool,
}

impl Default for SnapshotAssembler {
    fn default() -> Self {
        Self::new()
    }
}

impl SnapshotAssembler {
    /// Canonical "nothing is loaded" snapshot, published by `player_stop`.
    ///
    /// Owned by the assembler so the idle shape has exactly one definition: the
    /// app layer used to clear every field by hand, which silently drifted from
    /// `reset_to_idle` whenever a field was added. Only the persisted volume and
    /// mute carry over, so stopping does not make the bar jump back to 100 %.
    ///
    /// `seq` is left at 0: `SnapshotHub::publish` assigns it.
    pub fn idle_snapshot(volume: f64, muted: bool) -> PlayerSnapshot {
        let mut assembler = Self::new();
        assembler.set_volume(volume);
        assembler.set_muted(muted);
        assembler.build()
    }

    pub fn new() -> Self {
        Self {
            status: PlayerStatus::Idle,
            paused: false,
            position: 0.0,
            duration: 0.0,
            volume: 100.0,
            muted: false,
            buffering: false,
            buffered: 0.0,
            video_width: 0,
            video_height: 0,
            audio_tracks: Vec::new(),
            subtitle_tracks: Vec::new(),
            error: None,
            pending_seek: None,
            entry_id: None,
            pending_starts: None,
            dirty: false,
        }
    }

    pub fn status(&self) -> PlayerStatus {
        self.status
    }

    pub fn is_playing(&self) -> bool {
        self.status == PlayerStatus::Playing
    }

    pub fn is_dirty(&self) -> bool {
        self.dirty
    }

    pub fn video_width(&self) -> i64 {
        self.video_width
    }

    pub fn video_height(&self) -> i64 {
        self.video_height
    }

    pub fn mark_dirty(&mut self) {
        self.dirty = true;
    }

    pub fn clear_dirty(&mut self) {
        self.dirty = false;
    }

    pub fn set_volume(&mut self, volume: f64) {
        if volume.is_finite() && (volume - self.volume).abs() > f64::EPSILON {
            self.volume = volume.clamp(0.0, 100.0);
            self.dirty = true;
        }
    }

    pub fn set_muted(&mut self, muted: bool) {
        if muted != self.muted {
            self.muted = muted;
            self.dirty = true;
        }
    }

    pub fn set_buffering(&mut self, buffering: bool) {
        if self.accepts_file_properties() && buffering != self.buffering {
            self.buffering = buffering;
            self.dirty = true;
        }
    }

    pub fn set_paused(&mut self, paused: bool) {
        if !self.accepts_file_properties() || paused == self.paused {
            return;
        }
        self.paused = paused;
        match self.status {
            PlayerStatus::Playing => self.status = PlayerStatus::Paused,
            PlayerStatus::Paused if !paused => self.status = PlayerStatus::Playing,
            _ => {}
        }
        self.dirty = true;
    }

    pub fn set_position(&mut self, position: f64) {
        if !position.is_finite() || position < 0.0 || !self.accepts_file_properties() {
            return;
        }
        // `ended` stays parked at duration (see contract); `idle` must stay at
        // 0 even when a time-pos event was already queued before `stop`.
        if matches!(
            self.status,
            PlayerStatus::Idle | PlayerStatus::Ended | PlayerStatus::Error
        ) {
            return;
        }
        self.position = position;
        // No dirty flag: time-pos changes at 20-60 Hz and is published on the
        // 5 Hz tick instead of once per property event.
    }

    pub fn set_duration(&mut self, duration: f64) {
        if !duration.is_finite() || duration < 0.0 || !self.accepts_file_properties() {
            return;
        }
        // Same stale-event protection as `set_position`.
        if self.status == PlayerStatus::Idle {
            return;
        }
        if (duration - self.duration).abs() > f64::EPSILON {
            self.duration = duration;
            self.dirty = true;
        }
    }

    /// `demuxer-cache-time`: the last timestamp the demuxer has buffered.
    pub fn set_buffered(&mut self, seconds: f64) {
        if self.status == PlayerStatus::Idle || !self.accepts_file_properties() {
            return;
        }
        let next = if seconds.is_finite() { seconds.max(0.0) } else { 0.0 };
        if (next - self.buffered).abs() > TIME_EPSILON {
            self.buffered = next;
            self.dirty = true;
        }
    }

    pub fn set_video_size(&mut self, width: i64, height: i64) {
        if self.status == PlayerStatus::Idle || !self.accepts_file_properties() {
            return;
        }
        let width = width.max(0);
        let height = height.max(0);
        if width != self.video_width || height != self.video_height {
            self.video_width = width;
            self.video_height = height;
            self.dirty = true;
        }
    }

    pub fn set_tracks(&mut self, audio: Vec<PlayerTrack>, subtitles: Vec<PlayerTrack>) {
        if !self.accepts_file_properties() {
            return;
        }
        if audio != self.audio_tracks || subtitles != self.subtitle_tracks {
            self.audio_tracks = audio;
            self.subtitle_tracks = subtitles;
            self.dirty = true;
        }
    }

    pub fn begin_open(&mut self, start_seconds: Option<f64>) {
        let start = start_seconds.filter(|s| s.is_finite() && *s > 0.0).unwrap_or(0.0);
        self.status = PlayerStatus::Loading;
        self.paused = false;
        self.position = start;
        self.duration = 0.0;
        self.buffering = false;
        self.buffered = 0.0;
        self.error = None;
        // The start position is applied by mpv itself, before the first frame
        // (see `handle_open`). A post-load seek here would decode the same
        // position twice and was the reason resume flashed frame 0 first.
        // `pending_seek` is reserved for `seek` commands that arrive while the
        // file is still loading. Clearing it also drops a stale seek left by
        // an open that failed before FILE_LOADED.
        self.pending_seek = None;
        self.entry_id = None;
        self.pending_starts = None;
        self.video_width = 0;
        self.video_height = 0;
        self.audio_tracks.clear();
        self.subtitle_tracks.clear();
        self.dirty = true;
    }

    pub(crate) fn expect_entry(&mut self, id: i64) {
        self.entry_id = None;
        self.pending_starts = Some(id..=id);
    }

    fn expects_entry(&self, id: i64) -> bool {
        self.pending_starts.as_ref().is_some_and(|ids| ids.contains(&id))
    }

    pub(crate) fn on_start_file(&mut self, id: i64) -> bool {
        if !self.expects_entry(id) {
            return false;
        }
        self.pending_starts = None;
        self.entry_id = Some(id);
        true
    }

    pub(crate) fn accepts_observer(&self, userdata: u64) -> bool {
        self.accepts_file_properties() && self.entry_id == Some(userdata as i64)
    }

    pub fn take_pending_seek(&mut self) -> Option<f64> {
        self.pending_seek.take()
    }

    pub fn set_pending_seek(&mut self, seconds: f64) {
        if seconds.is_finite() && seconds >= 0.0 {
            self.pending_seek = Some(seconds);
        }
    }

    /// FILE_LOADED has no id. It belongs to the preceding START_FILE in
    /// mpv's ordered event stream, never to a command still awaiting START.
    pub fn on_file_loaded(&mut self) -> bool {
        if self.status != PlayerStatus::Loading || !self.accepts_file_properties() {
            return false;
        }
        self.status = if self.paused {
            PlayerStatus::Paused
        } else {
            PlayerStatus::Playing
        };
        self.buffering = false;
        self.dirty = true;
        true
    }

    /// A matching ERROR is authoritative even if loading failed before the
    /// first frame. A replaced entry's ERROR is no different from its STOP.
    pub(crate) fn on_end_file(&mut self, end: &MpvEventEndFile, error: Option<String>) {
        if self.entry_id != Some(end.playlist_entry_id) && !self.expects_entry(end.playlist_entry_id) {
            return;
        }
        match end.reason {
            ffi::MPV_END_FILE_REASON_EOF => self.finish(),
            ffi::MPV_END_FILE_REASON_STOP | ffi::MPV_END_FILE_REASON_QUIT => self.reset_to_idle(),
            ffi::MPV_END_FILE_REASON_ERROR => {
                self.set_error(error.unwrap_or_else(|| "playback failed".to_string()));
            }
            ffi::MPV_END_FILE_REASON_REDIRECT if end.playlist_insert_num_entries > 0 => {
                let first = end.playlist_insert_id;
                let last = first.saturating_add(i64::from(end.playlist_insert_num_entries) - 1);
                self.entry_id = None;
                self.pending_starts = Some(first..=last);
            }
            _ => {}
        }
    }

    /// `eof-reached` property.
    pub fn set_eof_reached(&mut self, reached: bool) {
        if !self.accepts_file_properties() {
            return;
        }
        if reached {
            // Ignore a queued EOF notification from the file we just replaced.
            if matches!(self.status, PlayerStatus::Loading | PlayerStatus::Idle) {
                return;
            }
            self.finish();
        } else if self.status == PlayerStatus::Ended {
            self.status = if self.paused {
                PlayerStatus::Paused
            } else {
                PlayerStatus::Playing
            };
            self.dirty = true;
        }
    }

    pub fn set_idle_active(&mut self, idle: bool) {
        if !idle {
            return;
        }
        // Never clobber a terminal or in-progress state: mpv reports
        // idle-active after an END_FILE error too, keep-open may unload right
        // after EOF, and a queued notification from the replaced file must not
        // clear the pending seek of an open that is still loading.
        if matches!(
            self.status,
            PlayerStatus::Ended | PlayerStatus::Error | PlayerStatus::Loading
        ) {
            return;
        }
        if self.status != PlayerStatus::Idle {
            self.reset_to_idle();
        }
    }

    /// Explicit `player_stop` / `stop` command.
    pub fn on_stopped(&mut self) {
        self.reset_to_idle();
    }

    pub fn set_error(&mut self, message: impl Into<String>) {
        self.entry_id = None;
        self.pending_starts = None;
        self.pending_seek = None;
        self.status = PlayerStatus::Error;
        self.buffering = false;
        self.error = Some(message.into());
        self.dirty = true;
    }

    fn accepts_file_properties(&self) -> bool {
        self.entry_id.is_some()
    }

    fn finish(&mut self) {
        if self.status == PlayerStatus::Ended && self.error.is_none() {
            return;
        }
        self.status = PlayerStatus::Ended;
        self.buffering = false;
        self.error = None;
        self.dirty = true;
    }

    fn reset_to_idle(&mut self) {
        self.status = PlayerStatus::Idle;
        self.paused = false;
        self.position = 0.0;
        self.duration = 0.0;
        self.buffering = false;
        self.buffered = 0.0;
        self.error = None;
        self.pending_seek = None;
        self.entry_id = None;
        self.pending_starts = None;
        self.video_width = 0;
        self.video_height = 0;
        self.audio_tracks.clear();
        self.subtitle_tracks.clear();
        self.dirty = true;
    }

    pub fn build(&self) -> PlayerSnapshot {
        let position = if self.status == PlayerStatus::Ended {
            if self.duration > 0.0 {
                self.duration
            } else {
                self.position
            }
        } else if self.duration > 0.0 {
            self.position.clamp(0.0, self.duration + POSITION_EPSILON)
        } else {
            self.position.max(0.0)
        };

        PlayerSnapshot {
            seq: 0, // assigned by SnapshotHub
            status: self.status.as_str().to_string(),
            position_seconds: position,
            duration_seconds: self.duration,
            volume: self.volume,
            muted: self.muted,
            buffering: self.buffering,
            buffered_seconds: if self.duration > 0.0 {
                self.buffered.clamp(0.0, self.duration)
            } else {
                self.buffered.max(0.0)
            },
            video_width: self.video_width,
            video_height: self.video_height,
            audio_tracks: self.audio_tracks.clone(),
            subtitle_tracks: self.subtitle_tracks.clone(),
            error: self.error.clone(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::types::{PlayerStatus, PlayerTrack, TrackKind, STATUS_IDLE, STATUS_LOADING, STATUS_PLAYING};

    fn asm() -> SnapshotAssembler {
        let mut asm = SnapshotAssembler::new();
        asm.begin_open(None);
        asm.expect_entry(1);
        assert!(asm.on_start_file(1));
        assert!(asm.on_file_loaded());
        asm
    }

    #[test]
    fn idle_to_loading_to_playing() {
        let mut asm = SnapshotAssembler::new();
        assert_eq!(asm.status(), PlayerStatus::Idle);
        asm.begin_open(None);
        assert_eq!(asm.build().status, STATUS_LOADING);
        assert!(asm.is_dirty());
        asm.clear_dirty();
        asm.expect_entry(1);
        assert!(asm.on_start_file(1));
        asm.set_duration(600.0);
        assert!(asm.is_dirty(), "duration change must mark dirty");
        asm.clear_dirty();
        asm.set_position(1.0);
        assert!(!asm.is_dirty(), "time-pos must not mark dirty");
        asm.on_file_loaded();
        assert_eq!(asm.build().status, STATUS_PLAYING);
        assert!(asm.is_playing());
        assert_eq!(asm.build().position_seconds, 1.0);
    }

    #[test]
    fn stop_command_resets_everything() {
        let mut asm = asm();
        asm.set_tracks(
            vec![PlayerTrack::new(1, TrackKind::Audio, "a".into(), None, true)],
            vec![PlayerTrack::new(2, TrackKind::Subtitle, "s".into(), Some("eng".into()), true)],
        );
        asm.set_position(42.0);
        asm.set_duration(90.0);
        asm.set_video_size(1280, 720);
        asm.on_stopped();
        let snap = asm.build();
        assert_eq!(snap.status, STATUS_IDLE);
        assert_eq!(snap.position_seconds, 0.0);
        assert_eq!(snap.duration_seconds, 0.0);
        assert_eq!((snap.video_width, snap.video_height), (0, 0));
        assert!(snap.audio_tracks.is_empty());
        assert!(snap.subtitle_tracks.is_empty());
        assert!(snap.error.is_none());
    }
}
