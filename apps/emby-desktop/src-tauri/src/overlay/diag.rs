//! Unconditional, file-based diagnostics for the controls window.
//!
//! Three "the caption is still there" reports in a row, without any way to tell
//! whether the code meant to remove it ever ran, is why this exists. It cannot
//! depend on an environment variable (the application is started by
//! double-click, so a variable set in a shell is not inherited) and it cannot
//! use stderr (a release build is `windows_subsystem = "windows"` and has no
//! console at all).
//!
//! Every line carries a millisecond timestamp (time since start plus wall
//! clock), the file is truncated on every launch so it only ever describes the
//! run that reproduced the problem, and it is cut back to [`MAX_BYTES`] if a
//! session manages to grow that far.
//!
//! File: `<app config dir>/controls-diag.log`, i.e.
//! `%APPDATA%\com.ember.emby-desktop\controls-diag.log` on Windows.

use std::fs::{File, OpenOptions};
use std::io::Write;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Instant, SystemTime, UNIX_EPOCH};

/// Rotate in place instead of growing without bound.
pub const MAX_BYTES: u64 = 512 * 1024;

static PATH: OnceLock<Option<PathBuf>> = OnceLock::new();
static START: OnceLock<Instant> = OnceLock::new();
static FILE: Mutex<Option<File>> = Mutex::new(None);
static LINES: AtomicU64 = AtomicU64::new(0);

/// Commit the binary was built from, injected by `build.rs`.
pub fn build_id() -> &'static str {
    super::build_id()
}

/// `EMBY_DIAG=1` (or `true`) turns the diagnostic file on.
fn enabled() -> bool {
    static ENABLED: std::sync::OnceLock<bool> = std::sync::OnceLock::new();
    *ENABLED.get_or_init(|| crate::env_flag("EMBY_DIAG").unwrap_or(false))
}

pub fn path() -> Option<&'static PathBuf> {
    PATH.get().and_then(|path| path.as_ref())
}

/// Truncate the file and write the banner, and only when diagnostics were
/// explicitly asked for with `EMBY_DIAG=1`.
///
/// Opt-in on purpose: the log is a debugging tool, not part of normal
/// operation, and a shipped package should not leave a file in the user's
/// config directory. With the switch off nothing is created, nothing is
/// written, and every write below returns immediately.
///
/// Best effort throughout: a read-only directory may cost diagnostics,
/// never the overlay.
pub fn init(dir: Option<PathBuf>) {
    let path = if enabled() {
        dir.map(|dir| dir.join("controls-diag.log"))
    } else {
        None
    };
    let _ = PATH.set(path.clone());
    if let Some(path) = path.as_ref() {
        if let Some(parent) = path.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        // One launch, one file: what the user sends back always describes
        // the run that reproduced the problem.
        let _ = std::fs::remove_file(path);
    }
    let shown = match path.as_ref() {
        Some(path) => path.display().to_string(),
        None => "<no app config dir>".to_string(),
    };
    write(&format!(
        "=== controls diag start pid={} build={} file={shown} ===",
        std::process::id(),
        build_id(),
    ));
}

/// Append one timestamped line. Never panics, never blocks a window message
/// for longer than the write itself.
pub fn write(msg: &str) {
    let Some(Some(path)) = PATH.get() else {
        return;
    };
    let start = START.get_or_init(Instant::now);
    let rel = start.elapsed().as_millis();
    let epoch = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|since| since.as_millis())
        .unwrap_or(0);
    let mut guard = match FILE.lock() {
        Ok(guard) => guard,
        Err(poison) => poison.into_inner(),
    };
    if guard.is_none() {
        *guard = OpenOptions::new().create(true).append(true).open(path).ok();
    }
    let Some(file) = guard.as_mut() else {
        return;
    };
    let _ = writeln!(file, "[+{rel:>7}ms {epoch}] {msg}");
    let _ = file.flush();
    let lines = LINES.fetch_add(1, Ordering::Relaxed) + 1;
    if lines % 256 == 0 {
        if let Ok(meta) = file.metadata() {
            if meta.len() > MAX_BYTES {
                let _ = file.set_len(0);
                let _ = writeln!(
                    file,
                    "[+{rel:>7}ms {epoch}] --- truncated at {MAX_BYTES} bytes ---"
                );
            }
        }
    }
}

/// One line describing a window. Everything needed to decide whether a
/// visible artifact could have been painted by it: class, title, style,
/// extended style, rectangle and owning thread.
pub fn describe(tag: &str, hwnd: windows_sys::Win32::Foundation::HWND) {
    use windows_sys::Win32::Foundation::RECT;
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        GetClassNameW, GetWindowLongPtrW, GetWindowRect, GetWindowThreadProcessId,
        GetWindowTextW, GWL_EXSTYLE, GWL_STYLE,
    };

    if hwnd.is_null() {
        write(&format!("{tag}: <null hwnd>"));
        return;
    }
    let mut class = [0u16; 128];
    let mut title = [0u16; 256];
    let mut rect = RECT {
        left: 0,
        top: 0,
        right: 0,
        bottom: 0,
    };
    let mut class_text = String::new();
    let mut title_text = String::new();
    let (tid, style, ex_style) = unsafe {
        let class_len = GetClassNameW(hwnd, class.as_mut_ptr(), class.len() as i32);
        if class_len > 0 {
            class_text = utf16(&class[..class_len as usize]);
        }
        let title_len = GetWindowTextW(hwnd, title.as_mut_ptr(), title.len() as i32);
        if title_len > 0 {
            title_text = utf16(&title[..title_len as usize]);
        }
        let _ = GetWindowRect(hwnd, &mut rect);
        (
            GetWindowThreadProcessId(hwnd, std::ptr::null_mut()),
            GetWindowLongPtrW(hwnd, GWL_STYLE) as u32,
            GetWindowLongPtrW(hwnd, GWL_EXSTYLE) as u32,
        )
    };
    let raw = hwnd as isize;
    write(&format!(
        "{tag}: hwnd=0x{raw:x} tid={tid} class={class_text:?} title={title_text:?} \
         style=0x{style:08x} ex=0x{ex_style:08x} rect=({},{},{},{}) size={}x{}",
        rect.left,
        rect.top,
        rect.right,
        rect.bottom,
        rect.right - rect.left,
        rect.bottom - rect.top,
    ));
}

/// The window region as Windows actually holds it, plus the rectangle it
/// falls back to when no region is set. The visible white strip has to be
/// inside one of these to have any chance of coming from this window.
pub fn region(tag: &str, hwnd: windows_sys::Win32::Foundation::HWND) {
    use windows_sys::Win32::Foundation::RECT;
    use windows_sys::Win32::Graphics::Gdi::GetWindowRgnBox;

    if hwnd.is_null() {
        return;
    }
    let mut box_rect = RECT {
        left: 0,
        top: 0,
        right: 0,
        bottom: 0,
    };
    let kind = unsafe { GetWindowRgnBox(hwnd, &mut box_rect) };
    // `GetWindowRgnBox` returns the region type and copies its bounding box,
    // which is what has to be compared against the visible white strip.
    write(&format!(
        "{tag}: region kind={kind} box=({},{},{},{}) size={}x{}",
        box_rect.left,
        box_rect.top,
        box_rect.right,
        box_rect.bottom,
        box_rect.right - box_rect.left,
        box_rect.bottom - box_rect.top,
    ));
}


/// `GetClassNameW`/`GetWindowTextW` fill a UTF-16 buffer.
fn utf16(units: &[u16]) -> String {
    String::from_utf16_lossy(units)
}

// ---- controls diagnostics ---
