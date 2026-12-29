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
    use tauri::PhysicalPosition;

    use super::geometry::*;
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
    fn control_bar_height_scales_with_window_height() {
        let bottom = |height| active_bands(1280, height, 1.0, false).bottom_height;
        assert_eq!(bottom(320), 64);
        assert_eq!(bottom(430), 64);
        assert_eq!(bottom(665), 68);
        assert_eq!(bottom(900), 72);
        assert_eq!(bottom(1200), 72);

        // The same logical bar at 200% scaling, rounded to physical pixels.
        let retina = |height: u32| active_bands(2560, height * 2, 2.0, false).bottom_height;
        assert_eq!(retina(431), 128);
        assert_eq!(retina(665), 136);

        // Expanding the menu still exposes the fixed 352px strip.
        assert_eq!(active_bands(1280, 800, 1.0, true).bottom_height, 352);
    }
}
