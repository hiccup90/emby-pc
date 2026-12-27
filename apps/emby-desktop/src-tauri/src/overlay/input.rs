//! Wake poller and click routing over the native video surface.

use tauri::AppHandle;

#[cfg(windows)]
use std::sync::atomic::Ordering;
#[cfg(windows)]
use std::sync::{Arc, Mutex};
#[cfg(windows)]
use std::time::{Duration, Instant};

#[cfg(windows)]
use tauri::{Emitter, Manager};

#[cfg(windows)]
use super::geometry::{point_in_rect, point_in_region_rect};
use super::state::OverlayState;
#[cfg(windows)]
use super::state::UiMode;
#[cfg(windows)]
use super::{CONTROLS_LABEL, MAIN_LABEL};

/// Cursor poll interval while the pointer is over the video.
///
/// A `WH_MOUSE_LL` hook would be the fully event-driven answer, but it needs a
/// dedicated message-pumping thread and, more importantly, it sits in the
/// system-wide input path: one slow callback there stalls the mouse for every
/// application on the machine. The poll below is two cheap reads
/// (`GetCursorPos` + `GetAsyncKeyState`) and is only ever active while the
/// overlay is in player mode, so it is kept — with the interval split by what
/// the tick is actually for (see the two constants below).
#[cfg(windows)]
const WAKE_POLL_ACTIVE: Duration = Duration::from_millis(16);
/// Interval while the pointer is outside the video rect. Nothing can happen
/// there, so this only has to notice the pointer coming back: 4 Hz instead of
/// the old fixed 20 Hz.
#[cfg(windows)]
const WAKE_POLL_IDLE: Duration = Duration::from_millis(250);
/// Squared movement threshold in physical pixels (3 px).
#[cfg(windows)]
const WAKE_MIN_MOVE_SQUARED: i64 = 9;

/// Last left-click handled by the stage poller, for double-click detection.
#[cfg(windows)]
static LAST_CLICK: Mutex<Option<(Instant, i32, i32)>> = Mutex::new(None);

/// True while any mouse button is physically down. Used only to delay the
/// click-through switch so a press in flight cannot be cancelled.
#[cfg(windows)]
pub(super) fn pointer_button_down() -> bool {
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::{
        GetAsyncKeyState, VK_LBUTTON, VK_MBUTTON, VK_RBUTTON,
    };

    let pressed = |vk: u16| unsafe { GetAsyncKeyState(vk as i32) } < 0;
    pressed(VK_LBUTTON) || pressed(VK_RBUTTON) || pressed(VK_MBUTTON)
}

#[cfg(not(windows))]
pub(super) fn pointer_button_down() -> bool {
    false
}

/// Returns (is-down, was-pressed-since-last-poll) for the left mouse button.
#[cfg(windows)]
fn left_button_state() -> (bool, bool) {
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::{GetAsyncKeyState, VK_LBUTTON};

    let state = unsafe { GetAsyncKeyState(VK_LBUTTON as i32) };
    (state < 0, (state as u16 & 0x0001) != 0)
}

impl OverlayState {
    /// Cursor-vs-video test for the wake poller. Returns `false` when the rect
    /// is unavailable so a transient failure cannot wake a hidden overlay.
    /// This is geometry only; the poller separately requires the app to be
    /// foreground and the pointer to be over our own window hierarchy.
    #[cfg(windows)]
    fn cursor_inside_video(&self, cursor: (i32, i32)) -> bool {
        let (mode, sync, video_rect) = {
            let inner = self.lock();
            (inner.mode, inner.sync, inner.last_video_rect)
        };
        if mode != UiMode::Player {
            return false;
        }
        let Some(sync) = sync else {
            return false;
        };
        if !sync.visible || sync.w <= 0.0 || sync.h <= 0.0 {
            return false;
        }
        let Some(video_rect) = video_rect else {
            return false;
        };
        point_in_rect(cursor, video_rect)
    }

    /// Screen-space test used by the click poller: true when the point is over
    /// the video and not over the (interactive) controls bar.
    #[cfg(windows)]
    fn is_stage_click(&self, app: &AppHandle, cursor: (i32, i32)) -> bool {
        let (mode, sync, shown, interactive, geometry, regions, video_rect) = {
            let inner = self.lock();
            (
                inner.mode,
                inner.sync,
                inner.controls_shown,
                inner.interactive,
                inner.last_geometry,
                inner.last_region_rects.clone(),
                inner.last_video_rect,
            )
        };
        if mode != UiMode::Player {
            return false;
        }
        let Some(sync) = sync else {
            return false;
        };
        if !sync.visible || sync.w <= 0.0 || sync.h <= 0.0 {
            return false;
        }
        let Some(video_rect) = video_rect else {
            return false;
        };
        if !point_in_rect(cursor, video_rect) {
            return false;
        }
        // Any point in the exact region passed to SetWindowRgn belongs to the
        // controls window. Everything outside it reaches the native video.
        if shown && interactive {
            if let (Some((gx, gy, _, _)), Some(regions)) = (geometry, regions) {
                if regions.iter().any(|&(left, top, right, bottom)| {
                    point_in_region_rect(
                        cursor,
                        (
                            gx.saturating_add(left),
                            gy.saturating_add(top),
                            gx.saturating_add(right),
                            gy.saturating_add(bottom),
                        ),
                    )
                }) {
                    return false;
                }
            }
        }
        // The pointer must actually be over our own window hierarchy: clicking
        // another app that happens to sit above the video rect must not steal
        // focus.
        cursor_over_main(app, cursor)
    }

    /// Focus the app (the native video window eats the click that would do it)
    /// and treat a second click inside the double-click window as "toggle
    /// fullscreen".
    #[cfg(windows)]
    fn on_stage_click(&self, app: &AppHandle, cursor: (i32, i32)) {
        if !self.is_stage_click(app, cursor) {
            return;
        }
        if let Some(main) = app.get_webview_window(MAIN_LABEL) {
            if let Ok(hwnd) = main.hwnd() {
                unsafe {
                    windows_sys::Win32::UI::WindowsAndMessaging::SetForegroundWindow(
                        hwnd.0 as isize as windows_sys::Win32::Foundation::HWND,
                    );
                }
            }
        }
        let _ = app.emit_to(CONTROLS_LABEL, "overlay-wake", ());
        let now = Instant::now();
        let mut last = LAST_CLICK
            .lock()
            .unwrap_or_else(|poison| poison.into_inner());
        let is_double = matches!(
            *last,
            Some((at, x, y))
                if now.duration_since(at) <= Duration::from_millis(unsafe {
                    windows_sys::Win32::UI::Input::KeyboardAndMouse::GetDoubleClickTime() as u64
                }) && (cursor.0 - x).abs() <= 4 && (cursor.1 - y).abs() <= 4
        );
        *last = if is_double {
            None
        } else {
            Some((now, cursor.0, cursor.1))
        };
        drop(last);
        if is_double {
            eprintln!("[overlay] stage double-click: toggle fullscreen");
            let _ = app.emit_to(MAIN_LABEL, "player-toggle-fullscreen", ());
        }
    }
}

// ---- cursor wake poller ------------------------------------------------------

/// Poll the cursor while the app runs: every 16 ms while the pointer is over
/// the video, 250 ms otherwise. The loop stays parked (no Win32 calls) outside
/// player UI mode; `stop_wake` is checked every tick and the thread is detached
/// so shutdown never waits on it. Besides waking the bar on pointer movement,
/// the same tick samples the left mouse button so a click on the native video
/// window (which swallows the real mouse event) still focuses the app and can
/// toggle fullscreen on a double-click.
#[cfg(windows)]
pub fn spawn_wake_poller(app: AppHandle) {
    let stop = match app.try_state::<OverlayState>() {
        Some(state) => Arc::clone(&state.wake_stop),
        None => return,
    };
    let spawned = std::thread::Builder::new()
        .name("overlay-wake".to_string())
        .spawn(move || {
            let mut last: Option<(i32, i32)> = None;
            let mut last_left_down = false;
            // Two rates instead of one fixed 50 ms tick: the fast rate is only
            // used while the pointer is over the video, where a movement means
            // something. Everywhere else the thread sleeps 250 ms, so an idle
            // library screen costs four Win32 reads per second instead of twenty.
            let mut interval = WAKE_POLL_IDLE;
            while !stop.load(Ordering::SeqCst) {
                std::thread::sleep(interval);
                if stop.load(Ordering::SeqCst) {
                    break;
                }

                let Some(state) = app.try_state::<OverlayState>() else {
                    break;
                };
                if !state.is_player_mode() {
                    // Stop tracking so re-entering player mode starts fresh.
                    last = None;
                    last_left_down = false;
                    interval = WAKE_POLL_IDLE;
                    continue;
                }
                let Some(cursor) = cursor_position() else {
                    continue;
                };
                // The video is a native mpv child window, so it swallows the
                // click that should focus the app / toggle fullscreen. Poll the
                // real button state and implement both here.
                let (left_down, left_pressed) = left_button_state();
                if (left_down && !last_left_down) || left_pressed {
                    state.on_stage_click(&app, cursor);
                }
                last_left_down = left_down;
                let inside = state.cursor_inside_video(cursor);
                if !inside {
                    // Re-entering the video starts a fresh movement baseline.
                    last = None;
                    interval = WAKE_POLL_IDLE;
                    continue;
                }
                interval = WAKE_POLL_ACTIVE;
                // A visible player is not necessarily the active one. Do not
                // wake its bar while another app owns the foreground, or while
                // another window covers the video rect. Keep the fast poll
                // rate: a click on the inactive video still has to reach
                // `on_stage_click`, which activates the app and wakes the bar
                // itself.
                if !foreground_is_ours() || !cursor_over_main(&app, cursor) {
                    last = None;
                    continue;
                }
                // Compare against the last wake, not the previous tick: slow
                // movement then still crosses the 3 px threshold eventually.
                match last {
                    Some((x, y)) => {
                        let dx = (cursor.0 - x) as i64;
                        let dy = (cursor.1 - y) as i64;
                        if dx * dx + dy * dy >= WAKE_MIN_MOVE_SQUARED {
                            // The controls page owns the show/hide timer; Rust
                            // only signals that the pointer moved over the video.
                            let _ = app.emit_to(CONTROLS_LABEL, "overlay-wake", ());
                            last = Some(cursor);
                        }
                    }
                    None => last = Some(cursor),
                }
            }
        });

    if let Err(err) = spawned {
        eprintln!("[overlay] could not start cursor poller: {err}");
    }
}

#[cfg(not(windows))]
pub fn spawn_wake_poller(_app: AppHandle) {}

#[cfg(windows)]
fn cursor_position() -> Option<(i32, i32)> {
    use windows_sys::Win32::Foundation::POINT;
    use windows_sys::Win32::UI::WindowsAndMessaging::GetCursorPos;

    let mut point = POINT::default();
    let ok = unsafe { GetCursorPos(&mut point) };
    (ok != 0).then_some((point.x, point.y))
}

/// Whether the foreground window belongs to this process.
///
/// The wake poller sees the video rectangle even when another application is
/// in front. Hover must only bring the controls back for the active player;
/// clicks are handled separately and still activate the app via
/// [`OverlayState::on_stage_click`].
#[cfg(windows)]
pub(crate) fn foreground_is_ours() -> bool {
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        GetForegroundWindow, GetWindowThreadProcessId,
    };

    let foreground = unsafe { GetForegroundWindow() };
    if foreground.is_null() {
        return false;
    }
    let mut process_id = 0;
    unsafe {
        GetWindowThreadProcessId(foreground, &mut process_id);
    }
    process_id == std::process::id()
}

/// Whether `cursor` is actually over the main window (or one of its children),
/// rather than another window that happens to cover the video rectangle.
#[cfg(windows)]
fn cursor_over_main(app: &AppHandle, cursor: (i32, i32)) -> bool {
    use windows_sys::Win32::Foundation::{HWND, POINT};
    use windows_sys::Win32::UI::WindowsAndMessaging::{IsChild, WindowFromPoint};

    let Some(main) = app.get_webview_window(MAIN_LABEL) else {
        return false;
    };
    let Ok(main) = main.hwnd() else {
        return false;
    };
    let main = main.0 as isize as HWND;
    let under = unsafe { WindowFromPoint(POINT { x: cursor.0, y: cursor.1 }) };
    !under.is_null() && (under == main || unsafe { IsChild(main, under) } != 0)
}
