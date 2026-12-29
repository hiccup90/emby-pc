//! Managed overlay state: modes, click-through, expansion and the handlers for
//! the commands, window events and wake poller.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use emby_mpv::{SeqLatch, VideoSync};
use tauri::window::Color;
use tauri::{AppHandle, Manager, WebviewWindow};

use super::chrome::reassert_controls_chrome;
use super::geometry::{overlay_margin, Bands, MoveBudget, RegionRect};
use super::OverlayRect;
use super::input::pointer_button_down;
use super::{log_diag, CLICK_THROUGH_MAX_PRESS, CONTROLS_LABEL, MAIN_LABEL};
#[cfg(windows)]
use super::window::{controls_hwnd, force_frame_redraw};

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum UiMode {
    App,
    Player,
}

pub(super) struct Inner {
    pub(super) mode: UiMode,
    pub(super) expanded: bool,
    pub(super) sync: Option<VideoSync>,
    /// Ignore out-of-order `video_sync` calls (page remounts send `seq == 0`).
    pub(super) latch: SeqLatch,
    /// Last geometry pushed to the controls window, to avoid redundant calls.
    pub(super) last_geometry: Option<(i32, i32, u32, u32)>,
    /// Last video rectangle in screen coordinates (physical px), captured by
    /// `present`. The 16 ms wake poller and click router read this instead of
    /// asking the window for scale/origin on every tick.
    #[cfg_attr(not(windows), allow(dead_code))]
    pub(super) last_video_rect: Option<(i32, i32, u32, u32)>,
    /// Base strip extents (physical px), kept for frame diagnostics.
    pub(super) last_bands: Option<Bands>,
    /// Exact window-relative physical rectangles last applied to SetWindowRgn.
    pub(super) last_region_rects: Option<Vec<RegionRect>>,
    /// DOM rectangles currently included in the native region, in CSS pixels.
    pub(super) extra_rects: Vec<OverlayRect>,
    pub(super) controls_shown: bool,
    /// Whether the controls should currently receive mouse input.
    pub(super) interactive: bool,
    /// Last click-through state actually applied to the controls window.
    /// `None` means "unknown"; it is forced to the desired value after `show()`.
    pub(super) cursor_ignored: Option<bool>,
    /// Bumped on every `interactive == true`; a deferred click-through whose
    /// generation is stale is dropped instead of swallowing a live press.
    pub(super) interaction_generation: u64,
    /// Fullscreen transitions hide the surface and must not let a late
    /// `video_sync`/`present` re-show it in the middle of the resize.
    pub(super) suspended: bool,
    /// Set by the first `present()` after showing: the window is temporarily
    /// at full height so the webview allocates the taller surface while the bar
    /// is still faded out. The next state change from the page (or
    /// `WARMUP_FALLBACK`) collapses it back to the bar strip.
    pub(super) warmup_pending: bool,
    /// Region signature the frame was last forced to compose with. A caption
    /// composed into the window surface *before* the styles were fixed is only
    /// removed by re-composing the frame, and the bug is intermittent, so every
    /// show and every distinct region gets one forced composition. `None` after
    /// a hide, which makes the next show force it again.
    pub(super) forced_region: Option<String>,
    /// Relocation budget for the margin layout: at most one move per frame,
    /// so a runaway event source cannot spin the UI thread.
    pub(super) move_budget: MoveBudget,
    /// Set while `present` is inside a Win32 geometry call. Window events that
    /// arrive re-entrantly are dropped instead of starting another placement:
    /// this is the feedback-loop guard, and it is only consulted when the
    /// margin layout is on.
    pub(super) applying_geometry: bool,
}

/// Managed state shared by the overlay commands, the window event handler and
/// the wake-up poller.
pub struct OverlayState {
    pub(super) inner: Mutex<Inner>,
    pub(super) wake_stop: Arc<AtomicBool>,
    /// Captured at construction on the Tauri main thread; used by the Windows
    /// frame-redraw path to avoid posting a redundant main-thread task.
    #[cfg_attr(not(windows), allow(dead_code))]
    pub(super) main_thread: std::thread::ThreadId,
}

impl OverlayState {
    pub fn new() -> Self {
        Self {
            inner: Mutex::new(Inner {
                mode: UiMode::App,
                expanded: false,
                sync: None,
                latch: SeqLatch::new(),
                last_geometry: None,
                last_video_rect: None,
                last_bands: None,
                last_region_rects: None,
                extra_rects: Vec::new(),
                controls_shown: false,
                interactive: false,
                // `configure_controls_window` starts click-through before the
                // state is created, so no first `set_ignore_cursor_events`
                // round-trip is needed here.
                cursor_ignored: Some(true),
                interaction_generation: 0,
                suspended: false,
                warmup_pending: false,
                forced_region: None,
                move_budget: MoveBudget::default(),
                applying_geometry: false,
            }),
            wake_stop: Arc::new(AtomicBool::new(false)),
            main_thread: std::thread::current().id(),
        }
    }

    #[cfg(windows)]
    fn is_main_thread(&self) -> bool {
        self.main_thread == std::thread::current().id()
    }

    pub(super) fn lock(&self) -> MutexGuard<'_, Inner> {
        self.inner
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
    }

    /// Force a frame + child repaint for a region that has not been composed
    /// since the last hide.
    ///
    /// The caption this fixes is intermittent: it is whatever frame happened to
    /// be composed while the window still carried one, and that composition can
    /// survive any number of style changes afterwards. So the rule is: every
    /// show, every wake from auto-hide, every distinct region, and after any
    /// strip that changed a style bit — never "only the first time", which
    /// would just bet on the bug appearing once. Repeated identical signatures
    /// are skipped, so a present loop cannot turn into a repaint loop.
    pub(super) fn force_frame_if_changed(
        &self,
        controls: &WebviewWindow,
        bands: Bands,
        signature: &str,
        reason: &str,
    ) {
        if bands.top_height == 0 || bands.top_width == 0 {
            return;
        }
        {
            let mut inner = self.lock();
            if inner.forced_region.as_deref() == Some(signature) {
                return;
            }
            inner.forced_region = Some(signature.to_string());
        }
        #[cfg(windows)]
        if let Ok(hwnd) = controls_hwnd(controls) {
            if self.is_main_thread() {
                force_frame_redraw(hwnd, signature, reason);
            } else {
                let hwnd = hwnd as isize;
                let signature = signature.to_string();
                let reason = reason.to_string();
                if let Err(err) = controls.run_on_main_thread(move || {
                    force_frame_redraw(
                        hwnd as windows_sys::Win32::Foundation::HWND,
                        &signature,
                        &reason,
                    );
                }) {
                    eprintln!("[overlay] could not post frame redraw: {err}");
                }
            }
        }
        #[cfg(not(windows))]
        {
            let _ = (controls, reason);
        }
    }

    /// Ask the cursor poller to exit. Threads are not joined: the app may be
    /// exiting and the poller only reads Win32 state, so a short-lived detached
    /// thread is preferable to blocking shutdown.
    pub fn stop_wake(&self) {
        self.wake_stop.store(true, Ordering::SeqCst);
        self.lock().move_budget.reset();
    }

    pub(super) fn is_player_mode(&self) -> bool {
        self.lock().mode == UiMode::Player
    }

    // ---- state transitions --------------------------------------------------

    pub fn set_mode(&self, app: &AppHandle, player: bool) -> Result<(), String> {
        let main = app
            .get_webview_window(MAIN_LABEL)
            .ok_or_else(|| "player_ui_mode: missing main window".to_string())?;

        // The main window keeps its frameless configuration in both modes, so
        // only the background and the overlay visibility change here. The mode
        // is set unconditionally to keep the call idempotent: repeating it
        // re-asserts the background and visibility after a remount.
        {
            let mut inner = self.lock();
            let next = if player { UiMode::Player } else { UiMode::App };
            let changed = inner.mode != next;
            inner.mode = next;
            // Leaving and re-entering the player is a new gesture budget.
            inner.suspended = false;
            if changed {
                eprintln!(
                    "[overlay] player_ui_mode -> {}",
                    if player { "player" } else { "app" }
                );
            }
        }

        // Either direction starts with a visible arrow: entering the player
        // shows the bar first; leaving must never leave the desktop cursor
        // hidden. Overlay visibility re-hides it once the bar fades.
        let app_for_cursor = app.clone();
        let _ = app.run_on_main_thread(move || {
            if let Some(service) = app_for_cursor.try_state::<crate::player::PlayerService>() {
                service.set_cursor_hidden(false);
            }
        });

        if player {
            let mut first_error = None;
            if let Err(err) = main.set_background_color(Some(Color(0, 0, 0, 255))) {
                first_error.get_or_insert_with(|| format!("set background: {err}"));
            }
            if let Err(err) = self.present(app) {
                first_error.get_or_insert(err);
            }
            match first_error {
                Some(err) => Err(format!("player_ui_mode(\"player\"): {err}")),
                None => Ok(()),
            }
        } else {
            // Leaving the player: drop the overlay first, then restore the
            // normal app background. Decorations are never touched: the window
            // is frameless for the whole app lifetime.
            self.hide(app);
            main.set_background_color(None::<Color>)
                .map_err(|err| format!("player_ui_mode(\"app\"): reset background: {err}"))
        }
    }

    pub(super) fn on_video_sync(&self, app: &AppHandle, sync: VideoSync) {
        let player = {
            let mut inner = self.lock();
            if sync.seq == 0 {
                // The page remounted and restarted its counter.
                inner.latch.reset();
                inner.move_budget.reset();
            }
            if !inner.latch.accept(sync.seq) {
                return;
            }
            inner.sync = Some(sync);
            inner.mode == UiMode::Player
        };
        if player {
            if let Err(err) = self.present(app) {
                eprintln!("[overlay] could not position controls: {err}");
            }
        }
    }

    pub fn set_expanded(&self, app: &AppHandle, expanded: bool, rects: Vec<OverlayRect>) {
        let player = {
            let mut inner = self.lock();
            inner.expanded = expanded;
            inner.extra_rects = rects;
            // The page reporting its state is the "webview is up and drawn"
            // signal the first-show warm-up waits for; clearing it here means
            // the `present` below also clips the surface back to the bar.
            inner.warmup_pending = false;
            inner.mode == UiMode::Player
        };
        if player {
            if let Err(err) = self.present(app) {
                eprintln!("[overlay] could not resize controls: {err}");
            }
        }
    }

    pub fn set_interactive(&self, app: &AppHandle, interactive: bool) {
        let (generation, settled) = {
            let mut inner = self.lock();
            if inner.interactive != interactive {
                eprintln!("[overlay] interactive -> {interactive}");
            }
            inner.interactive = interactive;
            // Same settle signal as `set_expanded`: the page sends this from its
            // own show/hide effect, so it means "the webview is up and has
            // drawn". Clearing the flag is not enough on its own — the region
            // has to be clipped back to the bar, which `present` does.
            let settled = std::mem::take(&mut inner.warmup_pending);
            if interactive {
                // Turning input on must win over any deferred click-through.
                inner.interaction_generation = inner.interaction_generation.wrapping_add(1);
            }
            (inner.interaction_generation, settled)
        };
        if settled {
            // Collapse the first-show full-height surface to the bar strip.
            if let Err(err) = self.present(app) {
                eprintln!("[overlay] warm-up collapse failed: {err}");
            }
        }
        if interactive {
            if let Some(controls) = app.get_webview_window(CONTROLS_LABEL) {
                // `apply_click_through` compares against the state last applied
                // to the OS, so repeated commands with the same value do not
                // rewrite GWL_EXSTYLE (which forces a frame refresh and made
                // the bar flicker), while `overlay_set_interactive(false)`
                // still recovers if the window was shown in between.
                self.apply_click_through(&controls);
            }
            return;
        }
        // Click-through is a *state*, not a delay: apply it now unless a mouse
        // button is physically down. The page calls this from its auto-hide
        // timer, which can fire between `pointerdown` and `pointerup`; switching
        // to `WS_EX_TRANSPARENT` inside that window drops the button-up and the
        // button click is never synthesized (the reported "play/pause and
        // fullscreen buttons do nothing" bug).
        //
        // The gesture is *observed*, not timed: the old code always slept 450 ms
        // first, so after every auto-hide the surface stayed clickable for
        // almost half a second and silently swallowed clicks meant for the
        // video, then waited up to 4 s more. The common case now costs nothing
        // and the button-down case lasts only as long as the gesture.
        if !pointer_button_down() {
            if let Some(controls) = app.get_webview_window(CONTROLS_LABEL) {
                self.apply_click_through(&controls);
            }
            return;
        }
        // Only reached while a button is held: wait for the release, bounded.
        let app = app.clone();
        std::thread::Builder::new()
            .name("overlay-click-through".to_string())
            .spawn(move || {
                let deadline = Instant::now() + CLICK_THROUGH_MAX_PRESS;
                while pointer_button_down() && Instant::now() < deadline {
                    std::thread::sleep(Duration::from_millis(16));
                }
                let Some(controls) = app.get_webview_window(CONTROLS_LABEL) else {
                    return;
                };
                let app_for_state = app.clone();
                let controls_for_main = controls.clone();
                if let Err(err) = controls.run_on_main_thread(move || {
                    let Some(state) = app_for_state.try_state::<OverlayState>() else {
                        return;
                    };
                    // Re-check on the main thread: the page may have turned
                    // input back on while this task was queued.
                    let still_wanted = {
                        let inner = state.lock();
                        !inner.interactive
                            && !inner.suspended
                            && inner.interaction_generation == generation
                    };
                    if still_wanted {
                        state.apply_click_through(&controls_for_main);
                    }
                }) {
                    eprintln!("[overlay] could not post click-through apply: {err}");
                }
            })
            .map(|_| ())
            .unwrap_or_else(|err| eprintln!("[overlay] click-through wait failed: {err}"));
    }

    /// Push the desired click-through state to the OS only when the applied
    /// state differs. `cursor_ignored == None` means "unknown" and is used
    /// right after `show()`, because showing can rewrite the ex-style.
    pub(super) fn apply_click_through(&self, controls: &WebviewWindow) {
        let (interactive, applied) = {
            let inner = self.lock();
            (inner.interactive, inner.cursor_ignored)
        };
        let ignore = !interactive;
        if applied == Some(ignore) {
            return;
        }
        match controls.set_ignore_cursor_events(ignore) {
            Ok(()) => {
                let generation = {
                    let mut inner = self.lock();
                    inner.cursor_ignored = Some(ignore);
                    inner.interaction_generation
                };
                // `set_ignore_cursor_events` rebuilds the whole style from
                // tao's window flags, so the caption strip has to run again.
                reassert_controls_chrome(controls);
                // Every wake (the bar coming back from auto-hide) composes the
                // frame once more before the bar is shown again. The region
                // does not change on an auto-hide cycle, so this is the only
                // point that can guarantee a clean frame for a wake.
                if !ignore {
                    // The guard has to be dropped before the call: the body of
                    // an `if let` keeps the scrutinee's temporaries alive, and
                    // `force_frame_if_changed` starts by locking this same
                    // mutex. `std::sync::Mutex` is not reentrant, so the
                    // original `if let Some(bands) = self.lock().last_bands`
                    // deadlocked the UI thread the moment the bar became
                    // interactive (pause) — the app stopped pumping messages
                    // while mpv kept playing.
                    let bands = { self.lock().last_bands };
                    if let Some(bands) = bands {
                        let signature = format!("wake-{generation}");
                        self.force_frame_if_changed(controls, bands, &signature, "wake");
                    }
                }
            }
            Err(err) => eprintln!("[overlay] could not set click-through to {ignore}: {err}"),
        }
    }

    /// Follow a main-window move/resize from the native event. The player page's
    /// video slot is a full-window layer, so its rectangle is always the client
    /// area: mirror that size into the last sync and present immediately.
    /// Waiting for the page's ResizeObserver -> rAF -> IPC round-trip made the
    /// controls window (and the bar height it derives from its own height)
    /// trail the window edge by a frame or more during a live resize.
    fn follow_main_window(&self, app: &AppHandle) {
        let Some(main) = app.get_webview_window(MAIN_LABEL) else {
            return;
        };
        let Ok(size) = main.inner_size() else {
            return;
        };
        let Ok(scale) = main.scale_factor() else {
            return;
        };
        if !scale.is_finite() || scale <= 0.0 {
            return;
        }
        let mut inner = self.lock();
        if let Some(sync) = inner.sync.as_mut() {
            sync.x = 0.0;
            sync.y = 0.0;
            sync.w = size.width as f64 / scale;
            sync.h = size.height as f64 / scale;
            sync.dpr = scale;
        }
        // A live move/resize must follow every event. The per-second relocation
        // budget is an anti-oscillation guard for geometry that can re-trigger
        // itself; charging a drag to it would drop updates after 60 moves and
        // defer them to the end of its window. Re-entrant events from our own
        // placement are still dropped by the caller's `applying_geometry`
        // check, and `geometry_needs_move` drops sub-pixel jitter.
        inner.move_budget.reset();
    }

    pub fn on_main_geometry(&self, app: &AppHandle) {
        if !self.is_player_mode() {
            return;
        }
        // Drop geometry events that our own placement caused. Only consulted
        // while the margin layout is active (`EMBY_TOP_MARGIN=0` turns it off
        // and with it this guard).
        if overlay_margin(1.0) > 0 && self.lock().applying_geometry {
            log_diag("geometry: on_main_geometry event dropped (applying_geometry)");
            return;
        }
        self.follow_main_window(app);
        if let Err(err) = self.present(app) {
            eprintln!("[overlay] could not follow main window: {err}");
        }
    }

    pub fn on_main_destroyed(&self) {
        self.stop_wake();
    }
}
