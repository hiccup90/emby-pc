//! Native caption/border hardening for the main and controls windows.

#[cfg(windows)]
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};

use tauri::WebviewWindow;

#[cfg(windows)]
use super::diag;
#[cfg(windows)]
use super::window::{controls_hwnd, force_frame_redraw};

// ---- main window chrome (Windows only) --------------------------------------

/// Remove the residual Win11 caption bits a frameless window keeps in its
/// style, without touching anything else.
///
/// Why this exists: `decorations: false` makes tao draw a zero-size non-client
/// area through `WM_NCCALCSIZE`, but it still creates the window with
/// `WS_CAPTION | WS_SYSMENU` (see tao's `WindowFlags::to_window_styles`) and
/// `WS_EX_WINDOWEDGE`. On Win11 that combination lets the DWM paint a 1px system
/// line along the top edge of the client area - visible exactly when the window
/// is flush with the top of the screen (dragged to the top / maximized), which
/// is the reported gap.
///
/// Deliberately minimal: `WS_THICKFRAME` is preserved when present (resize
/// borders, Aero Snap and the maximize insets depend on it) and never added, so
/// this is a no-op while tao has the borderless-fullscreen flag set and the
/// style legitimately has no frame bits. `WS_EX_WINDOWEDGE` (a 3D border that is
/// never drawn but still affects the frame calculation) is dropped.
///
/// Takes the raw `HWND` (as `isize`) instead of a Tauri window type: the
/// `on_window_event` callback hands out `&tauri::Window`, while `setup` only has
/// a `&WebviewWindow`, and both expose their own `hwnd()` behind `#[cfg(windows)]`.
/// Passing the handle keeps this callable from either place and from
/// non-Windows builds.
#[cfg(windows)]
pub fn harden_main_window_chrome(hwnd: isize) -> Result<(), String> {
    strip_native_caption(hwnd, "main window")
}

// ---- native caption guard ----------------------------------------------------
//
// Why this is a subclass and not another "strip after X" call.
//
// The previous attempt stripped `WS_CAPTION` after every Tauri call that was
// *believed* to rebuild the window style (`show`, `hide`,
// `set_ignore_cursor_events`). It did not hold, because that strip is a race,
// not an invariant:
//
// * tao rebuilds the whole `GWL_STYLE`/`GWL_EXSTYLE` from its flag set in
//   `WindowState::apply_diff`, and seventeen public setters reach it
//   (`set_visible`, `set_focusable`, `set_outer_position`, `set_inner_size`,
//   `set_resizable`, `set_minimizable`, `set_maximizable`, `set_closable`,
//   `set_ignore_cursor_events`, `set_minimized`, `set_maximized`,
//   `set_fullscreen`, `set_decorations`, `set_always_on_bottom`,
//   `set_always_on_top`, `set_rtl`, `set_undecorated_shadow`), plus one inside
//   tao's own `WM_DPICHANGED` handler (it clears `MAXIMIZED` when the inner
//   size changes) that application code can never hook. A list kept from the
//   outside cannot be complete.
// * `WebviewWindow::show()` is a request, not a call. tauri-runtime-wry runs
//   `WindowMessage::Show` inline on the event-loop thread, but posts it from any
//   other thread, and tao's `set_visible` itself defers through
//   `EventLoopThreadExecutor`. "Strip right after `show()` returned" is ordered
//   against machinery that has not run yet.
// * Even when the strip wins, `WS_CAPTION` had already been installed, so the
//   non-client area was recalculated and DWM composited a title bar. Clearing
//   the bit afterwards only schedules *another* recalculation, and the window is
//   `WS_EX_LAYERED` while it is click-through, so the painted caption can
//   survive in the layered surface until the frame is explicitly invalidated.
//
// So instead of winning the race, the bit is refused. `WM_STYLECHANGING` is
// sent to the window *before* `SetWindowLong(GWL_STYLE/GWL_EXSTYLE)` takes
// effect and hands the caller a `STYLESTRUCT` to modify. Clearing the caption
// there means the caption is never installed, whoever asks, from whichever
// thread, in whatever order. `WM_STYLECHANGED` is the backstop for a change
// that was already in flight when the guard went on, and `DwmSetWindowAttribute`
// stops DWM from rendering a non-client frame at all.

/// `WM_STYLECHANGING` and `WM_STYLECHANGED`; stable ABI values, declared here so
/// the constants sit next to the handler that depends on them.
#[cfg(windows)]
const WM_STYLECHANGING_MSG: u32 = 0x007C;
#[cfg(windows)]
const WM_STYLECHANGED_MSG: u32 = 0x007D;

/// `SetWindowSubclass` updates an existing `(proc, id)` pair instead of stacking
/// a second one, which is what makes installing this idempotent.
#[cfg(windows)]
const CHROME_SUBCLASS_ID: usize = 0x454D_4243; // "EMBC"

#[cfg(windows)]
static CAPTION_REFUSALS: AtomicU32 = AtomicU32::new(0);
/// One-shot flag so the "guard installed" line with the live style values is
/// printed once per process rather than on every re-assert.
#[cfg(windows)]
static CHROME_GUARD_LOGGED: AtomicBool = AtomicBool::new(false);

/// Print a chrome/style line and, when `EMBY_DIAG=1` is set, append it to
/// `%APPDATA%\com.ember.emby-desktop\controls-diag.log`.
///
/// The style values are the only runtime evidence that the caption guard is
/// doing its job, and a release build has no console at all
/// (`#![windows_subsystem = "windows"]` drops stderr), so the same lines have to
/// be reachable as a file the user can send along with a bug report. The file is
/// opt-in so a shipped package leaves nothing behind in the user's config
/// directory.
#[cfg(windows)]
fn log_chrome(line: &str) {
    eprintln!("{line}");
    diag::write(line);
}

/// The subclass procedure that owns the window style.
///
/// Everything it does not handle is forwarded with `DefSubclassProc`, so tao's
/// own window procedure (and any other subclass) keeps working unchanged.
#[cfg(windows)]
unsafe extern "system" fn caption_guard_proc(
    hwnd: windows_sys::Win32::Foundation::HWND,
    msg: u32,
    wparam: usize,
    lparam: isize,
    _id: usize,
    _data: usize,
) -> isize {
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        SetCursor, GWL_EXSTYLE, GWL_STYLE, STYLESTRUCT, WM_SETCURSOR, WS_CAPTION, WS_DLGFRAME,
        WS_EX_TOOLWINDOW, WS_EX_WINDOWEDGE,
    };

    match msg {
        WM_STYLECHANGING_MSG => {
            let index = wparam as i32;
            let styles = lparam as *mut STYLESTRUCT;
            if !styles.is_null() {
                let old = (*styles).styleOld;
                let asked = (*styles).styleNew;
                if index == GWL_STYLE {
                    (*styles).styleNew &= !(WS_CAPTION | WS_DLGFRAME);
                } else if index == GWL_EXSTYLE {
                    // `WS_EX_TOOLWINDOW` keeps the helper window out of
                    // Alt+Tab. tao has no flag for it, so every rebuild drops
                    // it; forcing it here is what makes the one-time
                    // `apply_tool_window_style` stick.
                    (*styles).styleNew =
                        ((*styles).styleNew & !WS_EX_WINDOWEDGE) | WS_EX_TOOLWINDOW;
                }
                let applied = (*styles).styleNew;
                if applied != asked {
                    let seen = CAPTION_REFUSALS.fetch_add(1, Ordering::Relaxed) + 1;
                    // Only the first one: it proves the guard is installed and
                    // running, and after that a line per rebuild would be log
                    // spam on a window that toggles the bar all session.
                    if seen == 1 {
                        log_chrome(&format!(
                            "[overlay] caption guard active: old=0x{old:08x} refused 0x{asked:08x} -> 0x{applied:08x} (idx={index}, further refusals not logged)"
                        ));
                    }
                }
            }
        }
        WM_SETCURSOR if crate::video_window::cursor_is_hidden() => {
            SetCursor(std::ptr::null_mut());
            return 1;
        }
        WM_STYLECHANGED_MSG => {
            // Backstop only. If a change was already queued when the guard went
            // on, the bits can still be present here; take them off again. The
            // strip re-enters this procedure through WM_STYLECHANGING, which then
            // refuses the caption, so this terminates.
            let index = wparam as i32;
            let styles = lparam as *const STYLESTRUCT;
            if !styles.is_null()
                && index == GWL_STYLE
                && (*styles).styleNew & (WS_CAPTION | WS_DLGFRAME) != 0
            {
                diag::write(&format!(
                    "STYLECHANGED idx={index} style=0x{:08x} STILL HAS CAPTION",
                    (*styles).styleNew
                ));
                let _ = strip_native_caption(hwnd as isize, "controls window");
            }
        }
        _ => {}
    }
    windows_sys::Win32::UI::Shell::DefSubclassProc(hwnd, msg, wparam, lparam)
}

/// Ask DWM not to render a non-client frame for this window at all.
///
/// The style guard already stops a caption from being *installed*; this stops
/// DWM from composing a non-client frame from whatever it has cached, which is
/// the other half of the problem. It is re-applied after every show because a
/// DWM transition (fullscreen, restore, monitor change) can drop the setting.
/// Best effort: not required for the style guard, so a failure on an older
/// build is reported by the caller and otherwise ignored.
#[cfg(windows)]
pub(super) fn disable_dwm_nc_rendering(hwnd: windows_sys::Win32::Foundation::HWND) -> i32 {
    use windows_sys::Win32::Graphics::Dwm::{
        DwmSetWindowAttribute, DWMWA_NCRENDERING_POLICY, DWMNCRP_DISABLED,
    };

    let policy: i32 = DWMNCRP_DISABLED;
    unsafe {
        DwmSetWindowAttribute(
            hwnd,
            DWMWA_NCRENDERING_POLICY as u32,
            &policy as *const i32 as *const core::ffi::c_void,
            std::mem::size_of::<i32>() as u32,
        )
    }
}
/// Put the guard on `hwnd` and switch DWM non-client rendering off.
///
/// Idempotent: `SetWindowSubclass` with the same `(proc, id)` updates the
/// existing entry, so the re-asserts further down can call this freely.
#[cfg(windows)]
fn install_caption_guard(hwnd: windows_sys::Win32::Foundation::HWND) -> Result<(), String> {
    use windows_sys::Win32::UI::Shell::SetWindowSubclass;

    let installed =
        unsafe { SetWindowSubclass(hwnd, Some(caption_guard_proc), CHROME_SUBCLASS_ID, 0) };
    if installed == 0 {
        // Both the API result and the error code: 87 (invalid parameter) would
        // mean a bad HWND, 0 with no error would mean the call never happened.
        let error = std::io::Error::last_os_error();
        diag::write(&format!(
            "guard: SetWindowSubclass -> 0 last_error={:?} ({error})",
            error.raw_os_error()
        ));
        return Err(format!("SetWindowSubclass failed: {error}"));
    }
    diag::write(&format!(
        "guard: SetWindowSubclass -> {installed} (last_error={:?})",
        std::io::Error::last_os_error().raw_os_error()
    ));

    let hr = disable_dwm_nc_rendering(hwnd);
    diag::write(&format!("guard: DwmSetWindowAttribute(NCRENDERING_POLICY) hr=0x{hr:08x}"));

    diag::describe("guard-installed", hwnd);
    diag::region("guard-installed", hwnd);
    if !CHROME_GUARD_LOGGED.swap(true, Ordering::Relaxed) {
        use windows_sys::Win32::UI::WindowsAndMessaging::{
            GetWindowLongPtrW, GWL_EXSTYLE, GWL_STYLE,
        };
        let style = unsafe { GetWindowLongPtrW(hwnd, GWL_STYLE) } as u32;
        let ex_style = unsafe { GetWindowLongPtrW(hwnd, GWL_EXSTYLE) } as u32;
        log_chrome(&format!(
            "[overlay] controls chrome guard installed: style 0x{style:08x} ex 0x{ex_style:08x}"
        ));
    }
    Ok(())
}

/// Remove the native caption/border bits tao always turns on.
///
/// tao's `WindowFlags::to_window_styles()` starts from
/// `WS_CAPTION | WS_CLIPSIBLINGS | WS_SYSMENU` and only strips `WS_CAPTION`
/// for `WS_CHILD` windows. Both windows here are frameless *owned* windows
/// (`Parent::OwnedBy` / `Parent::None`), so they come out of `CreateWindowExW`
/// with a real Win32 title bar that Windows paints in the system (light)
/// colour. `harden_main_window_chrome` has always handled that for the main
/// window. The controls window never needed it while its window region only
/// exposed the bottom strip — the caption sits at the top of the window and was
/// clipped away. Once the region started exposing the top-left band it became
/// visible as a white "half title bar" (icon + "Emby Controls") over the video.
///
/// Every `SetWindowLongPtrW(GWL_STYLE, ...)` triggers a non-client repaint, so
/// this must be re-run after any Tauri call that changes window flags:
/// `WindowState::apply_diff` in tao rebuilds the *whole* style from its flag
/// set on every change (`show`, `hide`, `set_ignore_cursor_events`), which puts
/// `WS_CAPTION` straight back.
#[cfg(windows)]
fn strip_native_caption(hwnd: isize, what: &str) -> Result<(), String> {
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        SetWindowLongPtrW, GWL_EXSTYLE, GWL_STYLE, SWP_FRAMECHANGED, SWP_NOACTIVATE,
        SWP_NOMOVE, SWP_NOSIZE, SWP_NOZORDER, WS_CAPTION, WS_DLGFRAME, WS_EX_WINDOWEDGE,
    };
    use windows_sys::Win32::UI::WindowsAndMessaging::{SetWindowPos, GetWindowLongPtrW};

    if hwnd == 0 {
        return Err(format!("{what} HWND is null"));
    }
    let hwnd = hwnd as windows_sys::Win32::Foundation::HWND;
    unsafe {
        let style = GetWindowLongPtrW(hwnd, GWL_STYLE) as u32;
        let ex_style = GetWindowLongPtrW(hwnd, GWL_EXSTYLE) as u32;
        // `WS_CAPTION` already covers `WS_BORDER | WS_DLGFRAME`; both are listed
        // so the intent survives a future constant rename.
        let wanted_style = style & !(WS_CAPTION | WS_DLGFRAME);
        let wanted_ex = ex_style & !WS_EX_WINDOWEDGE;
        if wanted_style == style && wanted_ex == ex_style {
            return Ok(());
        }
        if wanted_style != style {
            SetWindowLongPtrW(hwnd, GWL_STYLE, wanted_style as isize);
        }
        // The actual values, tagged with the moment they were taken: this is the
        // runtime evidence for "was the window still carrying a caption?", and it
        // must never print again on the controls window once the guard is on.
        log_chrome(&format!(
            "[overlay] {what} caption stripped: style 0x{style:08x} -> 0x{wanted_style:08x}, \
             ex 0x{ex_style:08x} -> 0x{wanted_ex:08x}"
        ));
        if wanted_ex != ex_style {
            SetWindowLongPtrW(hwnd, GWL_EXSTYLE, wanted_ex as isize);
        }
        // Recompute the non-client area so the change applies to the live window
        // instead of the next resize; NOSIZE/NOMOVE keeps this out of the resize
        // path and cannot recurse into `WindowEvent::Resized`.
        SetWindowPos(
            hwnd,
            std::ptr::null_mut(),
            0,
            0,
            0,
            0,
            SWP_FRAMECHANGED | SWP_NOACTIVATE | SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER,
        );
        // A caption that was already composited is not removed by the style write
        // alone: recompose the frame (and every child) right now, otherwise the
        // surface keeps showing the title bar it was last composed with even
        // though the style no longer has a caption. `InvalidateRect` alone only
        // marks the client area dirty and leaves the non-client frame in place,
        // which is why the strip used to win the style fight and lose the pixel.
        force_frame_redraw(hwnd, "style", "strip");
        // Read back instead of trusting the write: if some future tao/wry call
        // restores the caption through a path that bypasses the helpers in this
        // file, the bug shows up as a log line on the machine that can reproduce
        // it rather than as a white strip someone has to notice in a screenshot.
        // Deliberately a warning and not an `Err`: destroying the controls window
        // because a cosmetic style bit survived would be worse than the strip.
        let check = GetWindowLongPtrW(hwnd, GWL_STYLE) as u32;
        if check & (WS_CAPTION | WS_DLGFRAME) != 0 {
            log_chrome(&format!("[overlay] {what} still carries a native caption (style 0x{check:08x})"));
        }
    }
    Ok(())
}

#[cfg(not(windows))]
pub fn harden_main_window_chrome(_hwnd: isize) -> Result<(), String> {
    Ok(())
}

/// The controls window has the exact same tao quirk as the main window: it is
/// an *owned* popup (`parent(&main)` maps to `Parent::OwnedBy`), so
/// `WindowFlags::to_window_styles()` seeds `WS_CAPTION | WS_SYSMENU` and never
/// strips it again. Until task-35 the window region only exposed the bottom
/// strip, and the caption sits at the *top* of the window, so it was clipped
/// away and nobody noticed. The top-left band now exposes that corner, and
/// Windows paints the leftovers of a real Win32 title bar over the video: the
/// app icon plus the window title ("Emby Controls").
///
/// It is worse than a cosmetic overlay: `WS_CAPTION` makes the non-client area
/// taller, so the WebView2 client rect starts below the caption and every band
/// in `apply_region` is offset from the HTML it is supposed to match.
#[cfg(windows)]
pub(super) fn harden_controls_window_chrome(window: &WebviewWindow) -> Result<(), String> {
    let hwnd = controls_hwnd(window)?;
    // Order matters: the guard has to be in place *before* the current caption is
    // removed, so that from the first strip onwards nothing can put it back.
    // A failure to install it is reported loudly but is *not* fatal: the caller
    // destroys the controls window on `Err`, and losing the whole transport bar
    // over a title strip would be far worse than the strip coming back. Without
    // the guard the strips still run, so the old behaviour is the floor.
    if let Err(err) = install_caption_guard(hwnd) {
        log_chrome(&format!("[overlay] caption guard could not be installed: {err}"));
    }
    strip_native_caption(hwnd as isize, "controls window")
}

#[cfg(not(windows))]
pub(super) fn harden_controls_window_chrome(_window: &WebviewWindow) -> Result<(), String> {
    Ok(())
}

/// Re-assert the controls chrome after a call that makes tao rebuild the window
/// style (`show`, `hide`, `set_ignore_cursor_events`).
///
/// This is no longer what keeps the caption off — `install_caption_guard` is, by
/// refusing the bits in `WM_STYLECHANGING` however late the rebuild arrives. The
/// strip here is a cheap consistency check: it is a no-op once the guard is on,
/// and when it is *not* a no-op it prints the style it found, which is exactly
/// the evidence needed if the guard ever misses a path.
///
/// Deliberately strip-only. The guard is installed once, from the thread that
/// created the window (`SetWindowSubclass` may only be called from that thread),
/// while this runs from wherever the caller happens to be, including the
/// click-through worker. The write is posted to the window thread so it is
/// ordered after any rebuild tao queued from the caller's thread.
pub(super) fn reassert_controls_chrome(window: &WebviewWindow) {
    #[cfg(windows)]
    {
        let Ok(hwnd) = controls_hwnd(window).map(|hwnd| hwnd as isize) else {
            return;
        };
        let window = window.clone();
        let _ = window.run_on_main_thread(move || {
            if let Err(err) = strip_native_caption(hwnd, "controls window") {
                eprintln!("[overlay] could not strip the controls caption: {err}");
            }
        });
    }
    #[cfg(not(windows))]
    {
        let _ = window;
    }
}
