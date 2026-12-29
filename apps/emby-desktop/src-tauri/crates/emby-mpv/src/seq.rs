//! Monotonic sequence latch for `VideoSync` hand-offs.
//!
//! `video_sync` can be delivered out of order (IPC + `PostMessage`), so the
//! newest `seq` wins. Equal sequences are accepted: the UI may legitimately
//! re-send the same frame after a resize.

#[derive(Debug, Default)]
pub struct SeqLatch {
    last: Option<u64>,
}

impl SeqLatch {
    pub fn new() -> Self {
        Self { last: None }
    }

    /// Returns `true` when `seq` is not older than the last accepted value.
    pub fn accept(&mut self, seq: u64) -> bool {
        match self.last {
            Some(last) if seq < last => false,
            _ => {
                self.last = Some(seq);
                true
            }
        }
    }

    /// Start a new generation. Used when the UI sends `seq == 0`, which means
    /// "my counter restarted" (page remount), not an old snapshot.
    pub fn reset(&mut self) {
        self.last = None;
    }

    /// Next synthetic sequence, used internally for "hide" requests.
    // `next` here is the sequence API, not `Iterator::next`: this type is a
    // latch, and renaming it would obscure the call sites.
    #[allow(clippy::should_implement_trait)]
    pub fn next(&mut self) -> u64 {
        let seq = self.last.map(|last| last.saturating_add(1)).unwrap_or(1);
        self.last = Some(seq);
        seq
    }
}
