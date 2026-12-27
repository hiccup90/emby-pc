//! Transparent controls surface owned by the main player window.
//!
//! The video is a native child `HWND` of the main window (see
//! `video_window.rs`), so it always paints above WebView2. CSS controls in the
//! main page would be covered by it; instead this module owns a separate
//! `controls` window that is positioned over the bottom strip of the video
//! rectangle reported by `video_sync`.
//!
//! The surface covers the whole video rectangle so the top-left return/logo
//! strip and the bottom transport bar can live in one window and share one
//! auto-hide group; the window region (see [`window::apply_region`]) exposes only those
//! two strips, so everything between them stays click-through video.
//!
//! The window is an owned window of the main window (`.parent(&main)`): Windows
//! keeps it above its owner, hides it when the owner is minimized and destroys
//! it with the owner, so no topmost flag or focus-driven show/hide is needed. It never takes focus (`focused(false)` + `focusable(false)`) and is
//! click-through while the controls are faded out (`overlay_set_interactive`).
//! Geometry is kept in physical pixels and re-applied on main-window move,
//! resize and DPI changes, which arrive as Tauri window events (see `main.rs`);
//! nothing here polls the window rectangle.
//!
//! Visibility is driven only by `player_ui_mode` and `video_sync.visible`. While
//! the video is visible the overlay is shown once and then only moved/resized;
//! it is never hidden on focus changes. This avoids the show/hide + ex-style
//! churn that made the bar flicker. Pointer-move wakes, however, are gated on
//! the app being foreground: a player that is merely visible behind another
//! window must not pop its controls when the pointer crosses the video rect.
//!
//! Coordinate contract: `VideoSync.x/y/w/h` are CSS pixels relative to the
//! main webview client area. The client origin comes from `inner_position()`
//! (equal to `outer_position()` because the app window is always undecorated);
//! the clamp still uses the outer top so the overlay can never leave the window.
//!
//! Menus never resize the window. It always has the expanded size, and a
//! window region exposes only the bottom bar while no menu is open (see
//! [`OverlayState::present`]). Resizing on every open/close made WebView2
//! present one stale frame with the bar at the old offset, which showed as a
//! flash of the bar whenever a track was picked.
//!
//! Click routing: the surface is click-through while it is faded out, but the
//! page hides itself on a timer (`overlay_set_interactive(false)`). That call is
//! a state change applied immediately, with one guard: while a mouse button is
//! physically down the switch waits for the release (bounded, see
//! [`CLICK_THROUGH_MAX_PRESS`]). A press that started while the bar was still
//! interactive must not be turned into `WS_EX_TRANSPARENT` mid-gesture,
//! otherwise Win32 never delivers the matching button-up and the button's
//! `click` is never synthesized. Turning interaction *on* is always immediate
//! and cancels any pending click-through.
//!
//! Timing model — there are no fixed sleeps left on the interaction path. Every
//! transition is caused by an event (a command from the page, a window
//! message, a button state), and the two remaining timers are bounded
//! fallbacks whose only job is to recover from a page that stopped talking:
//!
//! | transition | before | now |
//! |---|---|---|
//! | click-through on | always wait 450 ms, then poll up to 4 s | apply now; wait only while a button is down |
//! | first-show collapse | sleep 220 ms unconditionally | page's own state change settles it; 400 ms fallback |
//! | cursor wake | 50 ms fixed poll | 16 ms while over the video, 250 ms elsewhere |

mod chrome;
#[cfg(windows)]
mod diag;
mod geometry;
mod input;
mod present;
mod state;
mod window;

use std::time::Duration;

use emby_mpv::VideoSync;
use serde::Deserialize;
use tauri::{AppHandle, Manager, State};

pub use chrome::harden_main_window_chrome;
#[cfg(windows)]
pub(crate) use input::foreground_is_ours;
pub use input::spawn_wake_poller;
pub use state::OverlayState;
pub use window::create_controls_window;

pub(crate) const CONTROLS_LABEL: &str = "controls";

/// Entry point for the `video_sync` command. Missing state (setup failed) is a
/// no-op: the video host already reports the real error to the page.
pub fn on_video_sync(app: &AppHandle, sync: VideoSync) {
    if let Some(state) = app.try_state::<OverlayState>() {
        state.on_video_sync(app, sync);
    }
}
const MAIN_LABEL: &str = "main";

/// Fullscreen transition, step 1: really hide the owned overlay window.
/// A no-op when setup never created it.
pub fn suspend(app: &AppHandle) {
    if let Some(state) = app.try_state::<OverlayState>() {
        state.suspend(app);
    }
}

/// Fullscreen transition, step 2: re-present the overlay at the last known
/// rectangle. Called once the main window has its new client size.
pub fn resume(app: &AppHandle) {
    if let Some(state) = app.try_state::<OverlayState>() {
        state.resume(app);
    }
}

/// Diagnostic line that exists on every platform; the Windows-only `diag`
/// module is what actually persists it there.
fn log_diag(line: &str) {
    #[cfg(windows)]
    diag::write(line);
    #[cfg(not(windows))]
    let _ = line;
}

/// Additional exposed DOM geometry, in CSS pixels relative to the controls
/// webview. The page sends only the error card and the seek preview band.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq)]
pub struct OverlayRect {
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
}

/// Commit the binary was built from, injected by `build.rs`.
fn build_id() -> &'static str {
    option_env!("EMBY_BUILD_SHA").unwrap_or("unknown")
}

/// Fallback bound for `overlay_set_interactive(false)` while a mouse button is
/// physically down. The normal path applies click-through immediately; this
/// only covers the case where the page's auto-hide timer fires between
/// `pointerdown` and `pointerup`, where switching to `WS_EX_TRANSPARENT`
/// mid-gesture would drop the button-up and the button's `click` would never be
/// synthesized (the reported "play/pause does nothing" bug). A stuck or dragged
/// button must not pin the surface interactive, hence the cap.
const CLICK_THROUGH_MAX_PRESS: Duration = Duration::from_millis(4000);
/// Fallback bound for the first-show warm-up. Normally the collapse is driven
/// by the page's first `overlay_set_interactive`/`overlay_set_expanded` after
/// the controls window is shown; this only fires when the page stays silent.
const WARMUP_FALLBACK: Duration = Duration::from_millis(400);

// ---- Tauri commands ----------------------------------------------------------

#[tauri::command]
pub fn player_ui_mode(
    app: AppHandle,
    mode: String,
    state: State<'_, OverlayState>,
) -> Result<(), String> {
    let player = match mode.as_str() {
        "player" => true,
        "app" => false,
        other => {
            return Err(format!(
                "player_ui_mode: unknown mode {other:?} (expected \"player\" or \"app\")"
            ));
        }
    };
    state.set_mode(&app, player)
}

#[tauri::command]
pub fn overlay_set_expanded(
    app: AppHandle,
    expanded: bool,
    rects: Vec<OverlayRect>,
    state: State<'_, OverlayState>,
) -> Result<(), String> {
    state.set_expanded(&app, expanded, rects);
    Ok(())
}

#[tauri::command]
pub fn overlay_set_interactive(
    app: AppHandle,
    interactive: bool,
    state: State<'_, OverlayState>,
) -> Result<(), String> {
    state.set_interactive(&app, interactive);
    Ok(())
}

#[tauri::command]
pub fn overlay_drag_window(app: AppHandle) -> Result<(), String> {
    let main = app
        .get_webview_window(MAIN_LABEL)
        .ok_or_else(|| "overlay_drag_window: missing main window".to_string())?;
    main.start_dragging()
        .map_err(|err| format!("overlay_drag_window: {err}"))
}

#[cfg(test)]
mod tests {
    use std::time::{Duration, Instant};

    use tauri::PhysicalPosition;

    use super::geometry::*;
    use super::state::{Inner, UiMode};
    use super::*;

    fn video(x: f64, y: f64, w: f64, h: f64) -> VideoSync {
        VideoSync {
            seq: 1,
            visible: true,
            video_visible: true,
            x,
            y,
            w,
            h,
            dpr: 1.0,
        }
    }

    #[test]
    fn default_geometry_applies_the_top_margin() {
        // The margin layout is the shipped default: the window is lifted by
        // `NC_SAFE_MARGIN` logical pixels and grows by exactly that much.
        let sync = video(0.0, 40.0, 1280.0, 720.0);
        let shipped = compute_geometry(PhysicalPosition::new(100, 50), 50, 1.0, &sync);
        let explicit = compute_geometry_with_margin(
            PhysicalPosition::new(100, 50),
            50,
            1.0,
            &sync,
            NC_SAFE_MARGIN as i32,
        );
        assert_eq!(shipped, explicit);
        assert_eq!(shipped, (100, 50, 1280, 760));
        // Video top is at 90; the window top is 40 above it.
        assert_eq!(shipped.1 + NC_SAFE_MARGIN as i32, 90);
    }

    #[test]
    fn default_region_starts_at_the_margin() {
        let bands = active_bands(1280, 760, 1.0, false);
        let [top, bottom] = region_rects(1280, 760, bands, NC_SAFE_MARGIN as i32);
        assert_eq!(top, (0, 40, 620, 128));
        assert_eq!(bottom, (0, 664, 1280, 760));
    }

    #[test]
    fn margin_off_restores_the_old_geometry_and_region() {
        // `EMBY_TOP_MARGIN=0` has to reproduce the pre-margin build exactly.
        let plain = compute_geometry_with_margin(
            PhysicalPosition::new(100, 50),
            50,
            1.0,
            &video(0.0, 40.0, 1280.0, 720.0),
            0,
        );
        assert_eq!(plain, (100, 90, 1280, 720));

        let full_bleed = compute_geometry_with_margin(
            PhysicalPosition::new(100, 50),
            50,
            1.0,
            &video(0.0, 0.0, 1280.0, 720.0),
            0,
        );
        assert_eq!(full_bleed, (100, 50, 1280, 720));

        let bands = active_bands(1280, 720, 1.0, false);
        let [top, bottom] = region_rects(1280, 720, bands, 0);
        assert_eq!(top, (0, 0, 620, 88));
        assert_eq!(bottom, (0, 624, 1280, 720));
    }

    #[test]
    fn margin_layout_lifts_the_window_and_keeps_the_video_top() {
        let sync = video(0.0, 0.0, 1280.0, 720.0);
        let no_margin = compute_geometry_with_margin(
            PhysicalPosition::new(0, 0),
            0,
            1.0,
            &sync,
            0,
        );
        let with_margin = compute_geometry_with_margin(
            PhysicalPosition::new(0, 0),
            0,
            1.0,
            &sync,
            40,
        );
        // Same bottom edge, same width, window lifted by exactly the margin.
        assert_eq!(with_margin.1, no_margin.1 - 40);
        assert_eq!(with_margin.3, no_margin.3 + 40);
        assert_eq!(with_margin.2, no_margin.2);
        assert_eq!(with_margin.1 + with_margin.3 as i32, 720, "bottom edge kept");

        let bands = active_bands(with_margin.2, with_margin.3, 1.0, false);
        let [top, _] = region_rects(with_margin.2, with_margin.3, bands, 40);
        // First exposed row = window top + margin = the video's top edge.
        assert_eq!(top.1, 40);
        assert_eq!(with_margin.1 + top.1, 0);
    }

    #[test]
    fn css_overlay_rects_scale_clip_and_share_region_hit_geometry() {
        let rect = OverlayRect {
            x: 10.25,
            y: 20.25,
            w: 30.25,
            h: 10.25,
        };
        assert_eq!(
            css_rect_to_physical(rect, 1.5, 200, 100),
            Some((15, 30, 61, 46))
        );

        let clipped = OverlayRect {
            x: -5.0,
            y: 70.0,
            w: 20.0,
            h: 40.0,
        };
        assert_eq!(
            css_rect_to_physical(clipped, 2.0, 200, 200),
            Some((0, 140, 30, 200))
        );
        assert_eq!(
            css_rect_to_physical(
                OverlayRect {
                    x: 20.0,
                    y: 20.0,
                    w: 0.0,
                    h: 8.0,
                },
                2.0,
                200,
                200,
            ),
            None,
        );

        let floating = OverlayRect {
            x: 700.25,
            y: 120.25,
            w: 30.25,
            h: 10.25,
        };
        let bands = active_bands(1600, 300, 1.0, false);
        let regions = build_region_rects(1600, 300, bands, 0, 1.5, &[floating]);
        let scaled = regions[2];
        assert_eq!(scaled, (1050, 180, 1096, 196));
        assert!(regions.iter().any(|&region| point_in_region_rect((1050, 180), region)));
        assert!(regions.iter().any(|&region| point_in_region_rect((1095, 195), region)));
        assert!(!regions.iter().any(|&region| point_in_region_rect((1096, 195), region)));
        assert!(!regions.iter().any(|&region| point_in_region_rect((1095, 196), region)));
        // The dynamic rectangle is outside both the corner strip and the bar.
        assert!(!regions.iter().any(|&region| point_in_region_rect((1000, 150), region)));
    }

    #[test]
    fn geometry_hysteresis_ignores_one_pixel_of_jitter() {
        let target = (10, 20, 300, 200);
        assert!(geometry_needs_move(None, target));
        assert!(!geometry_needs_move(Some(target), target));
        assert!(!geometry_needs_move(Some((11, 21, 299, 201)), target));
        assert!(geometry_needs_move(Some((12, 20, 300, 200)), target));
        assert!(geometry_needs_move(Some((10, 22, 300, 200)), target));
        assert!(geometry_needs_move(Some((10, 20, 302, 200)), target));
        assert!(geometry_needs_move(Some((10, 20, 300, 202)), target));
    }

    fn exhaust_budget(budget: &mut MoveBudget, start: Instant) -> MoveRetry {
        for _ in 0..MAX_MOVES_PER_SECOND {
            assert_eq!(budget.request(start), MoveDecision::Apply);
        }
        let MoveDecision::Schedule(retry) = budget.request(start + Duration::from_millis(650)) else {
            panic!("first skipped move must schedule a trailing present");
        };
        retry
    }

    #[test]
    fn move_budget_caps_moves_per_second() {
        let mut budget = MoveBudget::default();
        let start = Instant::now();
        let retry = exhaust_budget(&mut budget, start);
        assert_eq!(retry.deadline, start + Duration::from_secs(1));
        for ms in 651..1000 {
            assert_eq!(
                budget.request(start + Duration::from_millis(ms)),
                MoveDecision::Coalesced
            );
        }
        assert_eq!(budget.request(retry.deadline), MoveDecision::Apply);
        assert!(!budget.take_retry(retry));
    }

    fn playing_with_pending_move() -> (OverlayState, MoveRetry) {
        let state = OverlayState::new();
        let start = Instant::now();
        let retry = {
            let mut inner = state.lock();
            inner.mode = UiMode::Player;
            inner.controls_shown = true;
            inner.sync = Some(video(10.0, 20.0, 640.0, 360.0));
            exhaust_budget(&mut inner.move_budget, start)
        };
        (state, retry)
    }

    #[test]
    fn trailing_move_is_due_once_and_cannot_rearm_itself() {
        for delay in [Duration::ZERO, Duration::from_secs(3)] {
            let (state, retry) = playing_with_pending_move();
            assert!(!state.take_move_retry(retry, retry.deadline - Duration::from_millis(1)));
            let now = retry.deadline + delay;
            assert!(state.take_move_retry(retry, now));
            assert!(!state.take_move_retry(retry, now));
            assert_eq!(state.lock().move_budget.request(now), MoveDecision::Apply);
        }
    }

    #[test]
    fn late_move_cannot_consume_a_retry_from_another_window_or_playback() {
        let mut budget = MoveBudget::default();
        let start = Instant::now();
        let old = exhaust_budget(&mut budget, start);
        let delayed = exhaust_budget(&mut budget, old.deadline);
        assert!(!budget.take_retry(old));
        budget.reset();
        // Even two playbacks with identical clock samples have distinct tickets.
        let current = exhaust_budget(&mut budget, old.deadline);
        assert_eq!(delayed.deadline, current.deadline);
        assert!(!budget.take_retry(delayed));
        assert!(budget.take_retry(current));
    }

    #[test]
    fn trailing_move_never_reenters_or_revives_hidden_controls() {
        let blocked = |change: fn(&mut Inner)| {
            let (state, retry) = playing_with_pending_move();
            change(&mut state.lock());
            assert!(!state.take_move_retry(retry, retry.deadline));
            assert!(state.lock().move_budget.pending.is_none());
        };
        blocked(|inner| inner.applying_geometry = true);
        blocked(|inner| inner.suspended = true);
        blocked(|inner| inner.controls_shown = false);
        blocked(|inner| inner.mode = UiMode::App);
        blocked(|inner| inner.sync = Some(VideoSync::hidden(2)));
        blocked(|inner| inner.sync = Some(video(0.0, 0.0, 0.0, 360.0)));

        let (state, retry) = playing_with_pending_move();
        state.stop_wake();
        assert!(!state.take_move_retry(retry, retry.deadline));
    }

    #[test]
    fn point_in_rect_uses_half_open_bounds() {
        let rect = (10, 20, 30, 40);
        assert!(point_in_rect((10, 20), rect));
        assert!(point_in_rect((39, 59), rect));
        assert!(!point_in_rect((9, 20), rect));
        assert!(!point_in_rect((10, 19), rect));
        assert!(!point_in_rect((40, 20), rect));
        assert!(!point_in_rect((10, 60), rect));
    }

    #[test]
    fn bands_expose_only_the_corner_and_the_bar() {
        let collapsed = active_bands(1280, 720, 1.0, false);
        assert_eq!(collapsed.top_width, 620);
        assert_eq!(collapsed.top_height, 88);
        assert_eq!(collapsed.bottom_height, 96);

        let expanded = active_bands(1280, 720, 1.0, true);
        assert_eq!(expanded.top_height, 88);
        assert_eq!(expanded.bottom_height, 352);

        // A short window never exposes strips larger than the window itself.
        let tiny = active_bands(320, 100, 1.0, true);
        assert_eq!(tiny.top_width, 320);
        assert!(tiny.top_height <= 100);
        assert!(tiny.bottom_height <= 100);
    }
}
