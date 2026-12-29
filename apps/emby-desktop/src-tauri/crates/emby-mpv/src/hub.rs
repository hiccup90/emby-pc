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
