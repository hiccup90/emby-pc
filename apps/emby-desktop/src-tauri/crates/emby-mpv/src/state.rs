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
    use crate::types::{TrackKind, STATUS_ENDED, STATUS_ERROR, STATUS_IDLE, STATUS_LOADING, STATUS_PAUSED, STATUS_PLAYING};

    fn end(id: i64, reason: i32) -> MpvEventEndFile {
        MpvEventEndFile {
            reason,
            error: 0,
            playlist_entry_id: id,
            playlist_insert_id: 0,
            playlist_insert_num_entries: 0,
        }
    }

    fn asm() -> SnapshotAssembler {
        let mut asm = SnapshotAssembler::new();
        asm.begin_open(None);
        asm.expect_entry(1);
        assert!(asm.on_start_file(1));
        assert!(asm.on_file_loaded());
        asm
    }

    #[test]
    fn idle_snapshot_is_canonical_and_keeps_volume() {
        let snapshot = SnapshotAssembler::idle_snapshot(42.0, true);
        assert_eq!(snapshot.status, STATUS_IDLE);
        assert_eq!(snapshot.seq, 0, "the hub assigns seq");
        assert_eq!(snapshot.volume, 42.0);
        assert!(snapshot.muted);
        assert_eq!(snapshot.position_seconds, 0.0);
        assert_eq!(snapshot.duration_seconds, 0.0);
        assert!(!snapshot.buffering);
        assert_eq!(snapshot.video_width, 0);
        assert_eq!(snapshot.video_height, 0);
        assert!(snapshot.audio_tracks.is_empty());
        assert!(snapshot.subtitle_tracks.is_empty());
        assert!(snapshot.error.is_none());
    }

    #[test]
    fn idle_snapshot_matches_a_stopped_assembler() {
        // The whole point of the constructor: the hand-rolled idle shape in the
        // app layer and `reset_to_idle` must not drift apart.
        let mut asm = asm();
        asm.set_volume(42.0);
        asm.set_muted(true);
        asm.on_stopped();
        assert_eq!(
            asm.build(),
            SnapshotAssembler::idle_snapshot(42.0, true),
            "idle_snapshot must equal a stopped assembler"
        );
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
    fn pause_toggles_playing_and_paused() {
        let mut asm = asm();
        asm.set_paused(true);
        assert_eq!(asm.build().status, STATUS_PAUSED);
        asm.set_paused(false);
        assert_eq!(asm.build().status, STATUS_PLAYING);
        // A pause report while loading must not change the status.
        let mut loading = SnapshotAssembler::new();
        loading.begin_open(None);
        loading.set_paused(true);
        assert_eq!(loading.build().status, STATUS_LOADING);
    }

    #[test]
    fn eof_parks_position_at_duration() {
        let mut asm = asm();
        asm.set_duration(120.0);
        asm.set_position(119.0);
        asm.set_eof_reached(true);
        let snap = asm.build();
        assert_eq!(snap.status, STATUS_ENDED);
        assert_eq!(snap.position_seconds, 120.0);
        assert_eq!(snap.duration_seconds, 120.0);

        // Later time-pos updates (keep-open) must not move the parked position.
        asm.set_position(30.0);
        assert_eq!(asm.build().position_seconds, 120.0);

        // Seeking back re-opens playback.
        asm.set_eof_reached(false);
        assert_eq!(asm.build().status, STATUS_PLAYING);
    }

    #[test]
    fn end_file_eof_also_reports_ended() {
        let mut asm = asm();
        asm.set_duration(42.0);
        asm.on_end_file(&end(1, ffi::MPV_END_FILE_REASON_EOF), None);
        let snap = asm.build();
        assert_eq!(snap.status, STATUS_ENDED);
        assert_eq!(snap.position_seconds, 42.0);
    }

    #[test]
    fn end_file_error_reports_message_and_survives_idle() {
        let mut asm = asm();
        asm.on_end_file(
            &end(1, ffi::MPV_END_FILE_REASON_ERROR),
            Some("Failed to open https://x/y.mkv".to_string()),
        );
        let snap = asm.build();
        assert_eq!(snap.status, STATUS_ERROR);
        assert_eq!(snap.error.as_deref(), Some("Failed to open https://x/y.mkv"));

        // mpv unloads the file after a failed open -> idle-active must not
        // hide the error from the UI.
        asm.set_idle_active(true);
        assert_eq!(asm.build().status, STATUS_ERROR);
        assert!(asm.build().error.is_some());
    }

    #[test]
    fn end_file_stop_returns_to_idle() {
        let mut asm = asm();
        asm.set_duration(10.0);
        asm.set_position(5.0);
        asm.on_end_file(&end(1, ffi::MPV_END_FILE_REASON_STOP), None);
        let snap = asm.build();
        assert_eq!(snap.status, STATUS_IDLE);
        assert_eq!(snap.position_seconds, 0.0);
        assert_eq!(snap.duration_seconds, 0.0);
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

    #[test]
    fn stale_properties_after_stop_cannot_revive_the_snapshot() {
        let mut asm = asm();
        asm.set_duration(100.0);
        asm.set_position(50.0);
        asm.set_video_size(1920, 1080);
        asm.on_stopped();

        // Property events that were already queued when `stop` ran.
        asm.set_position(50.0);
        asm.set_duration(100.0);
        asm.set_video_size(1920, 1080);
        asm.set_paused(false);

        let snap = asm.build();
        assert_eq!(snap.status, STATUS_IDLE);
        assert_eq!(snap.position_seconds, 0.0);
        assert_eq!(snap.duration_seconds, 0.0);
        assert_eq!((snap.video_width, snap.video_height), (0, 0));
    }

    #[test]
    fn a_late_file_loaded_after_stop_is_ignored() {
        let mut asm = SnapshotAssembler::new();
        asm.begin_open(Some(10.0));
        asm.expect_entry(2);
        asm.on_stopped();
        assert!(!asm.on_start_file(2));
        assert!(!asm.on_file_loaded());
        asm.on_end_file(&end(2, ffi::MPV_END_FILE_REASON_ERROR), None);
        asm.set_buffering(true);
        assert!(!asm.build().buffering);
        assert_eq!(asm.status(), PlayerStatus::Idle);
        assert_eq!(asm.take_pending_seek(), None);
    }

    #[test]
    fn idle_active_does_not_reset_ended_state() {
        let mut asm = asm();
        asm.set_duration(10.0);
        asm.set_eof_reached(true);
        asm.set_idle_active(true);
        assert_eq!(asm.build().status, STATUS_ENDED);
    }

    #[test]
    fn duration_change_marks_dirty_and_clamps_position() {
        let mut asm = asm();
        asm.set_duration(100.0);
        asm.set_position(100.03);
        assert_eq!(asm.build().position_seconds, 100.03);
        asm.set_position(100.5);
        assert!(asm.build().position_seconds <= 100.05);
        assert!(asm.is_dirty(), "duration change must mark dirty");
    }

    #[test]
    fn volume_and_mute_state() {
        let mut asm = SnapshotAssembler::new();
        asm.set_volume(150.0);
        assert_eq!(asm.build().volume, 100.0);
        asm.set_volume(-5.0);
        assert_eq!(asm.build().volume, 0.0);
        asm.set_muted(true);
        assert!(asm.build().muted);
        asm.set_volume(f64::NAN);
        assert_eq!(asm.build().volume, 0.0, "NaN volume is ignored");
    }

    #[test]
    fn an_open_leaves_no_post_load_seek_behind() {
        let mut asm = SnapshotAssembler::new();
        asm.begin_open(Some(90.0));
        assert_eq!(asm.build().position_seconds, 90.0);
        // mpv starts the file at that position itself (`start` option); a
        // second seek after FILE_LOADED would only re-decode the same spot.
        assert_eq!(asm.take_pending_seek(), None);

        let mut negative = SnapshotAssembler::new();
        negative.begin_open(Some(-10.0));
        assert_eq!(negative.build().position_seconds, 0.0);
        assert_eq!(negative.take_pending_seek(), None);
    }

    #[test]
    fn properties_before_start_file_belong_to_the_replaced_file() {
        let mut asm = SnapshotAssembler::new();
        asm.begin_open(Some(30.0));
        asm.set_position(1.0);
        asm.set_duration(600.0);
        asm.set_video_size(1920, 1080);
        // mpv has not switched the playlist entry yet: these are the old
        // file's events and must not overwrite the new resume point.
        assert_eq!(asm.build().position_seconds, 30.0);
        assert_eq!(asm.build().duration_seconds, 0.0);
        assert_eq!((asm.video_width(), asm.video_height()), (0, 0));

        asm.expect_entry(1);
        assert!(asm.on_start_file(1));
        asm.set_position(31.0);
        asm.set_duration(600.0);
        asm.set_video_size(1920, 1080);
        assert_eq!(asm.build().position_seconds, 31.0);
        assert_eq!(asm.build().duration_seconds, 600.0);
        assert_eq!((asm.video_width(), asm.video_height()), (1920, 1080));
    }

    #[test]
    fn a_new_open_drops_the_previous_seek() {
        let mut asm = SnapshotAssembler::new();
        asm.begin_open(None);
        asm.set_pending_seek(10.0);
        // The previous open never reached FILE_LOADED; the next file must not
        // inherit its seek.
        asm.begin_open(Some(30.0));
        assert_eq!(asm.take_pending_seek(), None);
    }

    #[test]
    fn a_seek_while_loading_survives_the_replaced_file() {
        let mut asm = SnapshotAssembler::new();
        asm.begin_open(Some(120.0));
        asm.expect_entry(2);
        // The user dragged the bar while the file was still loading.
        asm.set_pending_seek(300.0);
        // mpv stops the previous playlist entry while the new one loads.
        asm.on_end_file(&end(1, ffi::MPV_END_FILE_REASON_STOP), None);
        assert_eq!(asm.status(), PlayerStatus::Loading);

        // A queued eof/idle notification from the old file is ignored too.
        asm.set_eof_reached(true);
        asm.set_idle_active(true);
        assert_eq!(asm.status(), PlayerStatus::Loading);

        // FILE_LOADED applies the seek exactly once.
        assert!(asm.on_start_file(2));
        assert!(asm.on_file_loaded());
        assert_eq!(asm.take_pending_seek(), Some(300.0));
        assert_eq!(asm.take_pending_seek(), None);
        assert_eq!(asm.status(), PlayerStatus::Playing);
    }

    #[test]
    fn an_error_while_loading_still_reports_error() {
        let mut asm = SnapshotAssembler::new();
        asm.begin_open(Some(30.0));
        asm.expect_entry(2);
        asm.on_end_file(
            &end(2, ffi::MPV_END_FILE_REASON_ERROR),
            Some("playback failed: loading failed".to_string()),
        );
        assert_eq!(asm.status(), PlayerStatus::Error);
        assert!(asm.build().error.is_some());
        // The UI contract for `error` keeps the loading position for context.
        assert_eq!(asm.build().position_seconds, 30.0);
    }

    #[test]
    fn rapid_replacements_only_accept_the_requested_entry() {
        let mut asm = asm();
        asm.begin_open(Some(20.0));
        asm.expect_entry(2);
        // Both commands ran before the next wait_event. Entry 2 could even
        // be skipped entirely; we must not count STARTs or match by URL.
        asm.begin_open(Some(70.0));
        asm.expect_entry(4);
        asm.set_pending_seek(123.0);
        let loading = asm.build();
        assert!(!asm.on_file_loaded()); // still entry 1
        assert!(!asm.on_start_file(2));
        asm.set_paused(true);
        asm.set_buffering(true);
        asm.set_position(1.0);
        asm.set_duration(8.0);
        asm.set_tracks(vec![PlayerTrack::new(1, TrackKind::Audio, "old".into(), None, true)], vec![]);
        assert!(!asm.on_file_loaded());
        asm.on_end_file(&end(2, ffi::MPV_END_FILE_REASON_ERROR), Some("old".into()));
        assert_eq!(asm.build(), loading);
        assert!(asm.on_start_file(4));
        assert!(!asm.accepts_observer(2));
        assert!(asm.accepts_observer(4));
        assert!(asm.on_file_loaded());
        assert_eq!(asm.take_pending_seek(), Some(123.0));
        assert!(!asm.on_file_loaded());
        asm.on_end_file(&end(2, ffi::MPV_END_FILE_REASON_EOF), None);
        assert_eq!(asm.status(), PlayerStatus::Playing);
        assert_eq!(asm.build().position_seconds, 70.0);
    }

    #[test]
    fn failed_load_cannot_be_revived_and_next_open_can_play() {
        let mut asm = asm();
        asm.begin_open(None);
        asm.expect_entry(2);
        assert!(asm.on_start_file(2));
        asm.set_pending_seek(50.0);
        asm.on_end_file(&end(2, ffi::MPV_END_FILE_REASON_ERROR), Some("bad file".into()));
        assert!(!asm.on_file_loaded());
        assert_eq!(asm.take_pending_seek(), None);
        asm.set_eof_reached(true);
        assert_eq!(asm.build().error.as_deref(), Some("bad file"));
        asm.begin_open(None);
        asm.expect_entry(3);
        let mut redirect = end(3, ffi::MPV_END_FILE_REASON_REDIRECT);
        redirect.playlist_insert_num_entries = 1;
        redirect.playlist_insert_id = 4;
        asm.on_end_file(&redirect, None);
        assert!(asm.on_start_file(4));
        asm.set_paused(true);
        assert!(asm.on_file_loaded());
        assert_eq!(asm.status(), PlayerStatus::Paused);
        assert!(asm.build().error.is_none());
    }

    #[test]
    fn redirected_playlist_binds_only_the_entry_that_actually_starts() {
        let mut asm = asm();
        asm.begin_open(None);
        asm.expect_entry(3);
        assert!(asm.on_start_file(3));
        let mut redirect = end(3, ffi::MPV_END_FILE_REASON_REDIRECT);
        redirect.playlist_insert_id = 4;
        redirect.playlist_insert_num_entries = 3;
        asm.on_end_file(&redirect, None);
        assert!(!asm.on_start_file(3));
        assert!(!asm.on_start_file(7));
        assert!(asm.on_start_file(6));
        assert!(!asm.on_start_file(4));
        assert!(asm.on_file_loaded());
        asm.on_end_file(&end(4, ffi::MPV_END_FILE_REASON_ERROR), None);
        assert_eq!(asm.status(), PlayerStatus::Playing);
        assert!(asm.accepts_observer(6));
        assert!(!asm.accepts_observer(4));
    }

    #[test]
    fn buffering_flag_is_dirty_only_on_transition() {
        let mut asm = asm();
        asm.clear_dirty();
        asm.set_buffering(true);
        assert!(asm.is_dirty());
        asm.clear_dirty();
        asm.set_buffering(true);
        assert!(!asm.is_dirty());
    }
}
