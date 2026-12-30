//! System tray icon and its show/quit actions.
//!
//! Closing the main window normally shuts the app down; with
//! `minimizeToTray` enabled the close is turned into a hide instead (see
//! `main.rs`), and playback keeps running. The tray menu is then the only way
//! back or out.

use std::sync::atomic::{AtomicBool, Ordering};

use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Manager};

use crate::overlay;
use crate::player::PlayerService;

const TRAY_ID: &str = "main";
const MENU_SHOW: &str = "tray-show";
const MENU_QUIT: &str = "tray-quit";

/// Set when the user picks "退出"; the close handler then lets the window go.
static QUIT_REQUESTED: AtomicBool = AtomicBool::new(false);

pub fn quit_requested() -> bool {
    QUIT_REQUESTED.load(Ordering::SeqCst)
}

pub fn create(app: &AppHandle) -> tauri::Result<()> {
    let show_item = MenuItem::with_id(app, MENU_SHOW, "显示主窗口", true, None::<&str>)?;
    let quit_item = MenuItem::with_id(app, MENU_QUIT, "退出", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&show_item, &quit_item])?;
    let mut builder = TrayIconBuilder::with_id(TRAY_ID)
        .menu(&menu)
        .tooltip("Emby Desktop")
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id().as_ref() {
            MENU_SHOW => show_main(app),
            MENU_QUIT => quit_app(app),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                show_main(tray.app_handle());
            }
        });
    // On Windows the icon comes from the executable's icon resource; other
    // targets embed one. A missing icon must not stop the tray from existing.
    if let Some(icon) = app.default_window_icon().cloned() {
        builder = builder.icon(icon);
    }
    builder.build(app)?;
    Ok(())
}

/// Shows the main window again and re-presents the controls overlay.
pub fn show_main(app: &AppHandle) {
    let Some(window) = app.get_webview_window("main") else {
        return;
    };
    let _ = window.unminimize();
    let _ = window.show();
    let _ = window.set_focus();
    if let Some(state) = app.try_state::<overlay::OverlayState>() {
        state.resume(app);
    }
    if let Some(service) = app.try_state::<PlayerService>() {
        service.resync_video();
    }
}

/// Hides the main window and its controls overlay. Playback keeps running.
pub fn hide_to_tray(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.hide();
    }
    // The overlay is a separate owned window; hiding the owner does not hide
    // it, so suspend it explicitly and let `resume` bring it back.
    if let Some(state) = app.try_state::<overlay::OverlayState>() {
        state.suspend(app);
    }
}

fn quit_app(app: &AppHandle) {
    QUIT_REQUESTED.store(true, Ordering::SeqCst);
    match app.get_webview_window("main") {
        Some(window) => {
            // Runs the normal CloseRequested cleanup (mpv shutdown, window
            // state save) before the app exits.
            let _ = window.close();
        }
        None => app.exit(0),
    }
}
