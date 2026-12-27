//! Snapshot fan-out: keeps the newest snapshot, assigns `seq`, and pushes it to
//! the single registered sink (the Tauri `Channel` in the app layer).
//!
//! This is the only place `seq` is assigned, so `seq` is monotonic across
//! opens/stops/subscriptions and a stale snapshot can never overwrite a newer
//! one in the UI.

use std::sync::{Arc, Mutex, MutexGuard, Weak};

use crate::types::PlayerSnapshot;

/// Destination for snapshots. The Tauri layer implements this over
/// `tauri::ipc::Channel<PlayerSnapshot>`.
pub trait SnapshotSink: Send + Sync + 'static {
    fn publish(&self, snapshot: PlayerSnapshot);

    /// Returning `false` makes the hub drop this sink on the next publish.
    /// Used when a webview channel died (page reload / window closed).
    fn is_alive(&self) -> bool {
        true
    }
}

struct HubInner {
    latest: PlayerSnapshot,
    seq: u64,
    // A hub belongs to one host. Retirement revokes writes immediately but
    // the worker keeps its lease until the mpv handle has been destroyed.
    worker: Weak<WorkerSnapshots>,
    retired: bool,
    /// The single `player_subscribe` channel. `player_subscribe` has no
    /// unsubscribe counterpart: a new subscription replaces the old one, so
    /// there is exactly one sink at a time (a dead channel is dropped on the
    /// next publish).
    sink: Option<Arc<dyn SnapshotSink>>,
}

pub struct SnapshotHub {
    inner: Mutex<HubInner>,
}

/// The only snapshot writer passed to the mpv thread. Its owner keeps only
/// a Weak reference, so a detached thread still reserves the host by itself.
pub(crate) struct WorkerSnapshots {
    hub: Arc<SnapshotHub>,
}

impl WorkerSnapshots {
    pub(crate) fn retire(&self) {
        let committed = {
            let mut inner = self.hub.lock();
            if inner.retired {
                return;
            }
            inner.retired = true;
            let mut snapshot = PlayerSnapshot::default();
            snapshot.volume = inner.latest.volume;
            snapshot.muted = inner.latest.muted;
            SnapshotHub::commit(&mut inner, snapshot)
        };
        // The channel callback is outside both the hub lock and any lock held
        // by PlayerService::session when this method is called.
        self.hub.fan_out(&committed.0, committed.1.as_ref());
    }

    pub(crate) fn publish(&self, snapshot: PlayerSnapshot) -> Option<PlayerSnapshot> {
        self.update(|current| *current = snapshot)
    }

    pub(crate) fn update(
        &self,
        mutate: impl FnOnce(&mut PlayerSnapshot),
    ) -> Option<PlayerSnapshot> {
        let (snapshot, sink) = {
            let mut inner = self.hub.lock();
            // A new worker cannot claim this hub while `self` is alive.
            // Check under the commit lock, not before acquiring it.
            if inner.retired {
                return None;
            }
            let mut snapshot = inner.latest.clone();
            mutate(&mut snapshot);
            SnapshotHub::commit(&mut inner, snapshot)
        };
        self.hub.fan_out(&snapshot, sink.as_ref());
        Some(snapshot)
    }
}

impl Default for SnapshotHub {
    fn default() -> Self {
        Self::new()
    }
}

impl SnapshotHub {
    pub fn new() -> Self {
        Self {
            inner: Mutex::new(HubInner {
                latest: PlayerSnapshot::default(),
                seq: 0,
                worker: Weak::new(),
                retired: false,
                sink: None,
            }),
        }
    }

    fn lock(&self) -> MutexGuard<'_, HubInner> {
        // A panic while holding the hub lock must not poison playback forever.
        self.inner.lock().unwrap_or_else(|poison| poison.into_inner())
    }

    pub(crate) fn claim_worker(self: &Arc<Self>) -> Option<Arc<WorkerSnapshots>> {
        let mut inner = self.lock();
        if inner.worker.strong_count() != 0 {
            return None;
        }
        let worker = Arc::new(WorkerSnapshots { hub: Arc::clone(self) });
        inner.worker = Arc::downgrade(&worker);
        inner.retired = false;
        Some(worker)
    }

    /// Includes a worker still in terminate_destroy after a shutdown timeout.
    pub fn has_worker(&self) -> bool {
        self.lock().worker.strong_count() != 0
    }

    pub fn latest(&self) -> PlayerSnapshot {
        self.lock().latest.clone()
    }

    /// Assign a fresh `seq`, store, and fan out. The sink is invoked after the
    /// lock is released so a slow channel cannot block `player_snapshot`.
    pub fn publish(&self, snapshot: PlayerSnapshot) -> PlayerSnapshot {
        let (snapshot, sink) = {
            let mut inner = self.lock();
            Self::commit(&mut inner, snapshot)
        };
        self.fan_out(&snapshot, sink.as_ref());
        snapshot
    }

    /// Mutate the current snapshot and publish it.
    ///
    /// Read, mutate and store happen under one lock, so a `publish` from the
    /// mpv thread can never land in between and be overwritten by a stale copy
    /// (e.g. a volume change resurrecting `playing` right after `ended`).
    /// `mutate` must not call back into the hub: the lock is not reentrant.
    pub fn update(&self, mutate: impl FnOnce(&mut PlayerSnapshot)) -> PlayerSnapshot {
        let (snapshot, sink) = {
            let mut inner = self.lock();
            let mut snapshot = inner.latest.clone();
            mutate(&mut snapshot);
            Self::commit(&mut inner, snapshot)
        };
        self.fan_out(&snapshot, sink.as_ref());
        snapshot
    }

    /// Assign `seq`, store as latest, and hand back the sink to notify. The
    /// caller holds the lock; delivery happens after it is released.
    fn commit(
        inner: &mut HubInner,
        mut snapshot: PlayerSnapshot,
    ) -> (PlayerSnapshot, Option<Arc<dyn SnapshotSink>>) {
        inner.seq = inner.seq.wrapping_add(1);
        snapshot.seq = inner.seq;
        inner.latest = snapshot.clone();
        (snapshot, inner.sink.clone())
    }

    /// Deliver outside the lock, then drop a sink that reported a failed send
    /// (the webview went away).
    fn fan_out(&self, snapshot: &PlayerSnapshot, sink: Option<&Arc<dyn SnapshotSink>>) {
        let Some(sink) = sink else {
            return;
        };
        sink.publish(snapshot.clone());
        if !sink.is_alive() {
            // A page reload can install a new sink while this publish is in
            // flight. Only clear the sink that actually failed; otherwise the
            // healthy replacement is dropped and the player goes silent until
            // the page remounts.
            let mut inner = self.lock();
            if inner
                .sink
                .as_ref()
                .is_some_and(|current| Arc::ptr_eq(current, sink))
            {
                inner.sink = None;
            }
        }
    }

    /// Replaces the current subscription and immediately pushes the current
    /// snapshot (`player_subscribe` contract: the first message arrives without
    /// waiting).
    pub fn set_sink(&self, sink: Arc<dyn SnapshotSink>) {
        let latest = {
            let mut inner = self.lock();
            inner.sink = Some(sink.clone());
            inner.latest.clone()
        };
        sink.publish(latest);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::types::{PlayerSnapshot, STATUS_ENDED, STATUS_PAUSED, STATUS_PLAYING};
    use std::sync::atomic::{AtomicUsize, Ordering};

    struct CountingSink {
        count: Arc<AtomicUsize>,
        last_status: Arc<Mutex<String>>,
    }

    struct MortalSink {
        alive: std::sync::atomic::AtomicBool,
        delivered: AtomicUsize,
    }

    impl MortalSink {
        fn new() -> Self {
            Self {
                alive: std::sync::atomic::AtomicBool::new(true),
                delivered: AtomicUsize::new(0),
            }
        }
    }

    impl SnapshotSink for MortalSink {
        fn publish(&self, _snapshot: PlayerSnapshot) {
            self.delivered.fetch_add(1, Ordering::SeqCst);
            // Simulates a `Channel::send` failure for a gone webview.
            self.alive.store(false, Ordering::SeqCst);
        }

        fn is_alive(&self) -> bool {
            self.alive.load(Ordering::SeqCst)
        }
    }

    impl CountingSink {
        fn new() -> (Self, Arc<AtomicUsize>, Arc<Mutex<String>>) {
            let count = Arc::new(AtomicUsize::new(0));
            let status = Arc::new(Mutex::new(String::new()));
            (
                Self {
                    count: count.clone(),
                    last_status: status.clone(),
                },
                count,
                status,
            )
        }
    }

    impl SnapshotSink for CountingSink {
        fn publish(&self, snapshot: PlayerSnapshot) {
            self.count.fetch_add(1, Ordering::SeqCst);
            if let Ok(mut status) = self.last_status.lock() {
                *status = snapshot.status;
            }
        }
    }

    #[test]
    fn retired_worker_cannot_commit_or_release_a_live_host() {
        let hub = Arc::new(SnapshotHub::new());
        let (sink, count, _) = CountingSink::new();
        hub.set_sink(Arc::new(sink));
        let worker = hub.claim_worker().unwrap();
        let owner = Arc::downgrade(&worker);
        worker.update(|s| s.status = STATUS_PLAYING.into()).unwrap();
        let (release, wait) = std::sync::mpsc::channel();
        let thread = std::thread::spawn(move || {
            wait.recv().unwrap(); // simulate a delayed terminate_destroy
            assert!(worker.publish(PlayerSnapshot::default()).is_none());
            assert!(worker.update(|_| panic!("retired update ran")).is_none());
        });
        owner.upgrade().unwrap().retire();
        let latest = hub.update(|s| s.status = STATUS_PAUSED.into());
        assert!(hub.has_worker());
        assert!(hub.claim_worker().is_none());
        release.send(()).unwrap();
        thread.join().unwrap();
        assert_eq!(hub.latest(), latest);
        assert_eq!(
            count.load(Ordering::SeqCst),
            4,
            "worker play, retirement idle, and service update are all delivered"
        );
        assert!(!hub.has_worker());
        let next = hub.claim_worker().unwrap();
        assert!(owner.upgrade().is_none());
        assert_eq!(next.publish(PlayerSnapshot::default()).unwrap().seq, latest.seq + 1);
    }

    #[test]
    fn seq_is_monotonic_and_assigned_by_hub() {
        let hub = SnapshotHub::new();
        // A caller-supplied seq must be overwritten by the hub.
        let snapshot = PlayerSnapshot {
            seq: 999,
            ..PlayerSnapshot::default()
        };
        let first = hub.publish(snapshot.clone());
        let second = hub.publish(snapshot);
        assert_eq!(first.seq, 1);
        assert_eq!(second.seq, 2);
        assert_eq!(hub.latest().seq, 2);
    }

    #[test]
    fn update_mutates_and_bumps_seq() {
        let hub = SnapshotHub::new();
        let snap = hub.update(|s| s.status = STATUS_PLAYING.to_string());
        assert_eq!(snap.status, STATUS_PLAYING);
        assert_eq!(snap.seq, 1);
        assert_eq!(hub.latest().status, STATUS_PLAYING);
    }

    #[test]
    fn update_is_atomic_against_a_concurrent_publish() {
        let hub = Arc::new(SnapshotHub::new());
        hub.update(|s| s.status = STATUS_PLAYING.to_string());

        let mut worker = None;
        hub.update(|s| {
            // The mpv thread publishes `ended` while this update is mid-way.
            let other = Arc::clone(&hub);
            worker = Some(std::thread::spawn(move || {
                other.publish(PlayerSnapshot {
                    status: STATUS_ENDED.to_string(),
                    ..PlayerSnapshot::default()
                });
            }));
            // Give it time to run if it could; with the lock held it cannot.
            std::thread::sleep(std::time::Duration::from_millis(50));
            s.volume = 30.0;
        });
        worker.unwrap().join().unwrap();

        // The concurrent publish happened after the update, not inside it, so
        // it is the latest state. A stale copy must not have overwritten it.
        let latest = hub.latest();
        assert_eq!(latest.seq, 3);
        assert_eq!(latest.status, STATUS_ENDED);
    }

    #[test]
    fn new_sink_receives_current_snapshot_immediately() {
        let hub = SnapshotHub::new();
        hub.update(|s| s.status = STATUS_PAUSED.to_string());
        let (sink, count, status) = CountingSink::new();
        hub.set_sink(Arc::new(sink));
        assert_eq!(count.load(Ordering::SeqCst), 1);
        assert_eq!(status.lock().unwrap().as_str(), STATUS_PAUSED);

        hub.update(|s| s.status = STATUS_PLAYING.to_string());
        assert_eq!(count.load(Ordering::SeqCst), 2);
    }

    #[test]
    fn a_dead_sink_is_dropped_after_a_failed_publish() {
        let hub = SnapshotHub::new();
        let sink = Arc::new(MortalSink::new());
        hub.set_sink(sink.clone());

        // The first publish reaches the sink, which then reports itself dead.
        hub.publish(PlayerSnapshot::default());
        assert!(hub.lock().sink.is_none(), "dead channel must be dropped");
        let delivered = sink.delivered.load(Ordering::SeqCst);

        // No further deliveries once dropped.
        hub.publish(PlayerSnapshot::default());
        assert_eq!(sink.delivered.load(Ordering::SeqCst), delivered);
    }

    #[test]
    fn set_sink_replaces_the_previous_subscription() {
        let hub = SnapshotHub::new();
        let (old, old_count, _) = CountingSink::new();
        let (new, new_count, _) = CountingSink::new();
        hub.set_sink(Arc::new(old));
        assert_eq!(old_count.load(Ordering::SeqCst), 1); // current snapshot

        hub.set_sink(Arc::new(new));
        assert_eq!(new_count.load(Ordering::SeqCst), 1);

        hub.publish(PlayerSnapshot::default());
        assert_eq!(old_count.load(Ordering::SeqCst), 1, "old channel must be gone");
        assert_eq!(new_count.load(Ordering::SeqCst), 2);
    }

    #[test]
    fn a_fresh_hub_reports_a_valid_idle_snapshot() {
        let snapshot = SnapshotHub::new().latest();
        assert_eq!(snapshot.seq, 0);
        assert_eq!(snapshot.status, crate::types::STATUS_IDLE);
        assert_eq!(snapshot.position_seconds, 0.0);
        assert_eq!(snapshot.duration_seconds, 0.0);
        assert!(snapshot.audio_tracks.is_empty() && snapshot.subtitle_tracks.is_empty());
        assert!(snapshot.error.is_none());
        assert_eq!(snapshot.volume, 100.0);
        assert!(!snapshot.muted);
    }

    #[test]
    fn a_hub_without_a_subscriber_still_tracks_the_latest_snapshot() {
        let hub = SnapshotHub::new();
        hub.publish(PlayerSnapshot::default());
        hub.update(|s| s.status = STATUS_PLAYING.to_string());
        assert_eq!(hub.latest().seq, 2);
        assert_eq!(hub.latest().status, STATUS_PLAYING);
    }
}
