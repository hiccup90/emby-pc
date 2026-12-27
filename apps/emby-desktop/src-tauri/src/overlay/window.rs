//! Creation, placement and Win32 plumbing of the controls window.

use tauri::window::Color;
use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder};
#[cfg(not(windows))]
use tauri::PhysicalPosition;

use super::chrome::{harden_controls_window_chrome, reassert_controls_chrome};
#[cfg(windows)]
use super::chrome::disable_dwm_nc_rendering;
#[cfg(windows)]
use super::diag;
use super::geometry::{overlay_margin_css, RegionRect, EXPANDED_HEIGHT};
use super::{build_id, CONTROLS_LABEL, MAIN_LABEL};

/// Apply position and size in a single `SetWindowPos` so the bottom-anchored
/// overlay never paints at an intermediate rectangle while a menu expands.
/// The window's on-screen rectangle, for the relocation log.
#[cfg(windows)]
pub(super) fn window_rect(hwnd: windows_sys::Win32::Foundation::HWND) -> Option<(i32, i32, i32, i32)> {
    use windows_sys::Win32::Foundation::RECT;
    use windows_sys::Win32::UI::WindowsAndMessaging::GetWindowRect;

    let mut rect = RECT {
        left: 0,
        top: 0,
        right: 0,
        bottom: 0,
    };
    let ok = unsafe { GetWindowRect(hwnd, &mut rect) };
    if ok == 0 {
        return None;
    }
    Some((rect.left, rect.top, rect.right, rect.bottom))
}

pub(super) fn apply_bounds(controls: &WebviewWindow, geometry: (i32, i32, u32, u32)) -> Result<(), String> {
    #[cfg(windows)]
    {
        use windows_sys::Win32::UI::WindowsAndMessaging::{
            SetWindowPos, SWP_NOACTIVATE, SWP_NOOWNERZORDER, SWP_NOZORDER,
        };

        let hwnd = controls_hwnd(controls)?;
        let ok = unsafe {
            SetWindowPos(
                hwnd,
                std::ptr::null_mut(),
                geometry.0,
                geometry.1,
                geometry.2 as i32,
                geometry.3 as i32,
                SWP_NOACTIVATE | SWP_NOZORDER | SWP_NOOWNERZORDER,
            )
        };
        if ok == 0 {
            return Err("apply_bounds: SetWindowPos(controls) failed".to_string());
        }
        Ok(())
    }
    #[cfg(not(windows))]
    {
        controls
            .set_size(tauri::PhysicalSize::new(geometry.2, geometry.3))
            .map_err(|err| format!("set controls size: {err}"))?;
        controls
            .set_position(PhysicalPosition::new(geometry.0, geometry.1))
            .map_err(|err| format!("set controls position: {err}"))?;
        Ok(())
    }
}

/// Compose the window frame and every child again, right now.
///
/// This is what removes a caption that DWM already composited into the window
/// surface *before* the style guard existed. Marking the window dirty is not
/// enough: `InvalidateRect` repaints the client area, while the caption lives
/// in the non-client frame of the surface the window was last composed with.
/// `RDW_FRAME | RDW_UPDATENOW | RDW_ALLCHILDREN` re-composes that frame and
/// the layered surface under it, synchronously, so no frame with the stale
/// caption is ever presented again.
///
/// Evidence: the replay of this bug had the style guard working (no window in
/// the process carried `WS_CAPTION`) and the white strip still visible until
/// this call was added back.
#[cfg(windows)]
pub(super) fn force_frame_redraw(hwnd: windows_sys::Win32::Foundation::HWND, region: &str, reason: &str) {
    use windows_sys::Win32::Graphics::Gdi::{
        RedrawWindow, RDW_ALLCHILDREN, RDW_FRAME, RDW_INVALIDATE, RDW_UPDATENOW,
    };

    let result = unsafe {
        RedrawWindow(
            hwnd,
            std::ptr::null(),
            std::ptr::null_mut(),
            RDW_INVALIDATE | RDW_FRAME | RDW_UPDATENOW | RDW_ALLCHILDREN,
        )
    };
    diag::write(&format!(
        "frame forced redraw: region={region} reason={reason} result={result}"
    ));
}

/// Clip the controls window to the top-left return/logo strip and the bottom
/// transport strip. Everything else is neither drawn nor hit-tested, so clicks
/// over the video reach the video even though the window now covers it. Unlike
/// a resize, changing the region leaves the webview's size and layout alone, so
/// no stale frame can flash.
pub(super) fn apply_region(
    controls: &WebviewWindow,
    width: u32,
    height: u32,
    rects: &[RegionRect],
) -> Result<(), String> {
    #[cfg(windows)]
    {
        use windows_sys::Win32::Graphics::Gdi::{
            CombineRgn, CreateRectRgn, DeleteObject, SetWindowRgn, RGN_OR,
        };

        let hwnd = controls_hwnd(controls)?;
        // Always a concrete region, even for the whole window: clearing a
        // region makes Windows repaint the entire window, which showed up as a
        // one-frame flash the first time a menu opened.
        let region = unsafe { CreateRectRgn(0, 0, 0, 0) };
        if region.is_null() {
            return Err("apply_region: CreateRectRgn failed".to_string());
        }
        for &(left, top, right, bottom) in rects {
            let next = unsafe { CreateRectRgn(left, top, right, bottom) };
            if next.is_null() {
                unsafe { DeleteObject(region as _) };
                return Err("apply_region: CreateRectRgn failed".to_string());
            }
            let combined = unsafe { CombineRgn(region, region, next, RGN_OR) };
            unsafe { DeleteObject(next as _) };
            if combined == 0 {
                unsafe { DeleteObject(region as _) };
                return Err("apply_region: CombineRgn failed".to_string());
            }
        }
        // `bRedraw = 0`: the region only clips the existing WebView2 surface;
        // forcing a repaint here is what flashed the bar.
        let ok = unsafe { SetWindowRgn(hwnd, region, 0) };
        // No forced `RedrawWindow` here. The strip in `strip_native_caption` is
        // what repaints a frame that was already composited, and it only runs
        // when there is actually something to remove; forcing a full frame +
        // child repaint on every region change is exactly the flash this
        // function was changed to avoid.
        diag::write(&format!(
            "region: window={}x{} rects={rects:?} SetWindowRgn={ok}",
            width, height,
        ));
        if ok == 0 {
            unsafe {
                DeleteObject(region as _);
            }
            return Err("apply_region: SetWindowRgn(controls) failed".to_string());
        }
        Ok(())
    }
    #[cfg(not(windows))]
    {
        let _ = (controls, width, height, rects);
        Ok(())
    }
}

// ---- window creation ---------------------------------------------------------

/// Create the hidden controls window during `setup`. A failure is logged by the
/// caller and must not prevent the library UI from running.
pub fn create_controls_window(app: &AppHandle) -> Result<WebviewWindow, String> {
    // Diagnostics first, before anything that could fail: from here on every
    // interesting step of this window's life lands in one file the user can send
    // back, whether or not the overlay ends up working.
    #[cfg(windows)]
    diag::init(app.path().app_config_dir().ok());
    #[cfg(windows)]
    diag::write(&format!(
        "controls window requested: build={} diag={}",
        diag::build_id(),
        diag::path()
            .map(|path| path.display().to_string())
            .unwrap_or_else(|| "<none>".to_string()),
    ));

    let main = app
        .get_webview_window(MAIN_LABEL)
        .ok_or_else(|| "controls window: missing main window".to_string())?;

    // `.parent(&main)` makes this an owned window on Windows: it always stays
    // above the owner in the z-order, is hidden when the owner is minimized and
    // is destroyed with it. That replaces the old topmost window flag and the
    // focus-driven show/hide dance.
    let window = WebviewWindowBuilder::new(
        app,
        CONTROLS_LABEL,
        WebviewUrl::App("controls.html".into()),
    )
    .parent(&main)
    .map_err(|err| format!("controls parent: {err}"))?
    // The title is diagnostics, not decoration: the caption that keeps
    // reappearing is painted by Windows from exactly this string, so a
    // screenshot of the bug also proves which build produced it. `diag` puts the
    // same id in the log and into a small badge inside the controls page.
    // The build id stays in the title: it is what a screenshot of any future
    // chrome problem would show, without asking the user which binary they run.
    .title(format!("Emby Controls · {}", build_id()))
    .transparent(true)
    .decorations(false)
    .skip_taskbar(true)
    .shadow(false)
    .resizable(false)
    .focused(false)
    .focusable(false)
    .visible(false)
    .background_color(Color(0, 0, 0, 0))
    .inner_size(1.0, EXPANDED_HEIGHT)
    // A line of small print in the controls page itself, so "still broken" and
    // "built from the fixed commit" can be checked from one screenshot. Injected
    // from here because the page is a separate, otherwise untouched webview.
    .on_page_load(|webview, _payload| {
        // One line of small print with the build id. It is the cheapest way to
        // tell a "still broken" report from a stale install: a screenshot carries
        // the commit that produced it. Deliberately faint, pointer-transparent
        // and outside the interactive rows.
        let script = format!(
            "(() => {{ const tag = \"embypc-build\"; \
             if (!document.body || document.getElementById(tag)) return; \
             document.body.style.paddingTop = \"{margin}px\"; \
             const node = document.createElement(\"div\"); \
             node.id = tag; \
             node.textContent = \"build {}\"; \
             node.style.cssText = \"position:fixed;left:8px;bottom:2px;z-index:2147483647;\
             pointer-events:none;font:9px/1.2 monospace;color:rgba(255,255,255,.28);\
             text-shadow:0 0 2px rgba(0,0,0,.6);\"; \
             document.body.appendChild(node); \
             }})()",
            build_id(),
            margin = overlay_margin_css(),
        );
        let _ = webview.eval(script);
    })
    .build()
    .map_err(|err| format!("controls window: {err}"))?;

    if let Err(err) = configure_controls_window(&window) {
        #[cfg(windows)]
        diag::write(&format!("configure failed: {err}"));
        let _ = window.destroy();
        return Err(err);
    }

    // The survey that rules other windows in or out as the source of a visible
    // artifact: every window in play, with its rectangle, region and style.
    #[cfg(windows)]
    if let (Ok(controls_raw), Ok(main_raw)) = (controls_hwnd(&window), main.hwnd()) {
        let main_raw = main_raw.0 as isize as windows_sys::Win32::Foundation::HWND;
        diag::write("--- window survey (once per launch) ---");
        diag::describe("main", main_raw);
        diag::describe("controls", controls_raw);
        diag::region("controls", controls_raw);
    }
    Ok(window)
}

fn configure_controls_window(window: &WebviewWindow) -> Result<(), String> {
    // Invisible until a video rect is known; do not intercept the mouse while
    // parked.
    window
        .set_ignore_cursor_events(true)
        .map_err(|err| format!("controls click-through: {err}"))?;

    // `focusable(false)` already keeps the window non-activating through
    // Tauri, so only `WS_EX_TOOLWINDOW` (keep the helper out of Alt+Tab) is
    // set here. tao has no flag for it and drops it on every rebuild, so the
    // caption guard re-adds it inside `WM_STYLECHANGING` instead of patching it
    // back after each call.
    #[cfg(windows)]
    apply_tool_window_style(window)?;

    // The window is created with a real Win32 caption (see
    // `harden_controls_window_chrome`); strip it before the window is ever
    // shown so no frame can be composited with it.
    harden_controls_window_chrome(window)?;
    Ok(())
}

// ---- Win32 helpers (Windows only) -------------------------------------------

#[cfg(windows)]
pub(super) fn controls_hwnd(window: &WebviewWindow) -> Result<windows_sys::Win32::Foundation::HWND, String> {
    // Tauri returns `windows::Win32::Foundation::HWND` (a newtype over
    // `*mut c_void`); windows-sys uses the bare pointer alias.
    let hwnd = window
        .hwnd()
        .map_err(|err| format!("controls HWND: {err}"))?
        .0 as isize;
    Ok(hwnd as windows_sys::Win32::Foundation::HWND)
}

#[cfg(windows)]
fn apply_tool_window_style(window: &WebviewWindow) -> Result<(), String> {
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        GetWindowLongPtrW, SetWindowLongPtrW, GWL_EXSTYLE, WS_EX_TOOLWINDOW,
    };

    let hwnd = controls_hwnd(window)?;
    unsafe {
        let current = GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
        let wanted = current as u32 | WS_EX_TOOLWINDOW;
        if wanted as isize != current {
            SetWindowLongPtrW(hwnd, GWL_EXSTYLE, wanted as isize);
        }
        let check = GetWindowLongPtrW(hwnd, GWL_EXSTYLE) as u32;
        if check & WS_EX_TOOLWINDOW == 0 {
            return Err(format!(
                "controls ex-style is 0x{check:08x}; WS_EX_TOOLWINDOW missing"
            ));
        }
    }
    Ok(())
}

pub(super) fn show_controls(window: &WebviewWindow) -> Result<(), String> {
    // Tauri keeps its own VISIBLE flag in sync; calling `ShowWindow` directly
    // would desynchronise it. Activation stays suppressed by focusable(false).
    window.show().map_err(|err| format!("show controls: {err}"))?;
    // Hard fallback, re-applied on every show: DWM must not render a
    // non-client frame for this window, and a DWM transition can drop that
    // setting. The invalidation is what makes the next composition happen
    // instead of re-using the frame DWM already has.
    #[cfg(windows)]
    if let Ok(hwnd) = controls_hwnd(window) {
        let hr = disable_dwm_nc_rendering(hwnd);
        let invalidated = unsafe {
            windows_sys::Win32::Graphics::Gdi::InvalidateRect(hwnd, std::ptr::null(), 1)
        };
        diag::write(&format!(
            "show chrome: dwm_nc_hr=0x{hr:08x} invalidate={invalidated}"
        ));
    }
    // `show` goes through tao's `WindowState::apply_diff`, which rebuilds
    // GWL_STYLE/GWL_EXSTYLE from the window flag set and puts `WS_CAPTION`
    // back (`to_window_styles` seeds it unconditionally for owned windows).
    reassert_controls_chrome(window);
    Ok(())
}
