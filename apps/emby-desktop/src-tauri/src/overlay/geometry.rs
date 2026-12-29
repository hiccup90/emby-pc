//! Geometry, window regions, hit rectangles and the relocation budget for the
//! controls surface. Pure functions so both the Windows path and the tests can
//! share them.

use std::time::{Duration, Instant};

use emby_mpv::VideoSync;
use tauri::PhysicalPosition;

use super::OverlayRect;

/// Logical pixels the controls window is lifted above the video rectangle when
/// `EMBY_TOP_MARGIN=1` is set.
///
/// Windows paints a window's non-client area at the very top of the window, and
/// the white strip is exactly that. The window *region* decides which window
/// pixels exist at all: everything outside it is neither painted nor hit-tested.
/// Lifting the window by this margin and starting the region below it puts the
/// window's top edge outside the window's own shape, which is a structural fix
/// instead of a style/repaint fight.
///
/// 40 logical px covers the 45-physical-pixel caption measured on a 200% display.
/// This layout is the default; `EMBY_TOP_MARGIN=0` is the documented way back.
pub(super) const NC_SAFE_MARGIN: f64 = 40.0;

/// The top-margin layout is the default. `EMBY_TOP_MARGIN=0` (also `false`/`off`)
/// is the escape hatch back to the old geometry: `overlay_margin` then returns
/// zero, every geometry/region/hit-test formula reduces to the previous
/// behaviour, and the page gets no padding.
///
/// On real hardware the margin layout was verified end to end: no strip on
/// repeated pauses, strips in the right place, no stalls.
fn top_margin_enabled() -> bool {
    static ENABLED: std::sync::OnceLock<bool> = std::sync::OnceLock::new();
    *ENABLED.get_or_init(|| crate::env_flag("EMBY_TOP_MARGIN").unwrap_or(true))
}

/// The top margin in physical pixels; zero only when `EMBY_TOP_MARGIN=0`.
pub(super) fn overlay_margin(scale: f64) -> i32 {
    if !top_margin_enabled() {
        return 0;
    }
    (NC_SAFE_MARGIN * scale).round().max(1.0) as i32
}

/// The top margin in logical (CSS) pixels for the controls page padding.
pub(super) fn overlay_margin_css() -> i32 {
    if top_margin_enabled() {
        NC_SAFE_MARGIN as i32
    } else {
        0
    }
}

pub(super) type RegionRect = (i32, i32, i32, i32);

/// The two base rectangles the window region exposes, in window-relative
/// physical pixels: the top-left corner strip and the bottom bar.
///
/// Dynamic DOM rectangles are appended by `build_region_rects`; the resulting
/// list is used by both `SetWindowRgn` and click hit-testing.
pub(super) fn region_rects(width: u32, height: u32, bands: Bands, margin: i32) -> [RegionRect; 2] {
    let width = width as i32;
    let height = height as i32;
    let margin = margin.max(0).min(height.saturating_sub(1));
    let top_width = bands.top_width.min(width as u32) as i32;
    let top_bottom = (margin + bands.top_height.min(height as u32) as i32).min(height);
    let bottom_top = (height - bands.bottom_height.min(height as u32) as i32).max(margin);
    [
        (0, margin, top_width, top_bottom),
        (0, bottom_top, width, height),
    ]
}

/// Half-open screen-space hit test: left/top are inside, right/bottom are not.
#[cfg(windows)]
pub(super) fn point_in_rect(
    cursor: (i32, i32),
    (x, y, width, height): (i32, i32, u32, u32),
) -> bool {
    let right = x.saturating_add(width.min(i32::MAX as u32) as i32);
    let bottom = y.saturating_add(height.min(i32::MAX as u32) as i32);
    cursor.0 >= x && cursor.0 < right && cursor.1 >= y && cursor.1 < bottom
}

#[cfg(windows)]
pub(super) fn point_in_region_rect(cursor: (i32, i32), (left, top, right, bottom): RegionRect) -> bool {
    cursor.0 >= left && cursor.0 < right && cursor.1 >= top && cursor.1 < bottom
}

/// Convert a CSS-pixel DOM rectangle to clipped, half-open window-relative
/// physical bounds. Rounding both edges avoids width drift at fractional DPR.
pub(super) fn css_rect_to_physical(
    rect: OverlayRect,
    scale: f64,
    width: u32,
    height: u32,
) -> Option<RegionRect> {
    if !scale.is_finite()
        || scale <= 0.0
        || ![rect.x, rect.y, rect.w, rect.h].iter().all(|value| value.is_finite())
        || rect.w <= 0.0
        || rect.h <= 0.0
    {
        return None;
    }
    let right_css = rect.x + rect.w;
    let bottom_css = rect.y + rect.h;
    if !right_css.is_finite() || !bottom_css.is_finite() {
        return None;
    }
    let max_x = width.min(i32::MAX as u32) as f64;
    let max_y = height.min(i32::MAX as u32) as f64;
    let edge = |value: f64, limit: f64| (value * scale).round().clamp(0.0, limit) as i32;
    let bounds = (
        edge(rect.x, max_x),
        edge(rect.y, max_y),
        edge(right_css, max_x),
        edge(bottom_css, max_y),
    );
    (bounds.0 < bounds.2 && bounds.1 < bounds.3).then_some(bounds)
}

/// Build the exact physical rectangles shared by clipping and hit-testing.
pub(super) fn build_region_rects(
    width: u32,
    height: u32,
    bands: Bands,
    margin: i32,
    scale: f64,
    extras: &[OverlayRect],
) -> Vec<RegionRect> {
    let mut rects = region_rects(width, height, bands, margin).to_vec();
    rects.extend(
        extras
            .iter()
            .filter_map(|&rect| css_rect_to_physical(rect, scale, width, height)),
    );
    rects
}

/// Hysteresis for window repositioning, in physical pixels.
///
/// A window the compositor keeps nudging (or a geometry the page reports with a
/// fraction of a pixel of jitter) must not turn into a `SetWindowPos` per event:
/// with the margin layout that would be a visible feedback loop. One pixel of
/// slack is invisible and kills the oscillation.
const GEOMETRY_SLACK_PX: i32 = 1;

/// Whether the controls window actually has to move to reach `target`.
///
/// Returns `true` for a first placement and for any axis that differs by more
/// than [`GEOMETRY_SLACK_PX`]. Size and position are checked separately so a
/// one-pixel wobble in either one cannot keep a sixty-hertz present loop alive.
pub(super) fn geometry_needs_move(
    current: Option<(i32, i32, u32, u32)>,
    target: (i32, i32, u32, u32),
) -> bool {
    let Some((cx, cy, cw, ch)) = current else {
        return true;
    };
    let (x, y, w, h) = target;
    (x - cx).abs() > GEOMETRY_SLACK_PX
        || (y - cy).abs() > GEOMETRY_SLACK_PX
        || (w as i32 - cw as i32).abs() > GEOMETRY_SLACK_PX
        || (h as i32 - ch as i32).abs() > GEOMETRY_SLACK_PX
}

/// Relocation budget: at most [`MAX_MOVES_PER_SECOND`] window moves per second.
///
/// Only used when the margin layout is on. One move per frame lets the overlay
/// follow a normal drag. On Windows, skipped moves share one trailing present
/// at the end of the budget window, even if the drag has already ended.
pub(super) const MAX_MOVES_PER_SECOND: u32 = 60;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct MoveRetry {
    pub(super) deadline: Instant,
    pub(super) id: u64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum MoveDecision {
    Apply,
    Schedule(MoveRetry),
    Coalesced,
}

#[derive(Debug, Default)]
pub(super) struct MoveBudget {
    pub(super) window_end: Option<Instant>,
    pub(super) count: u32,
    pub(super) pending: Option<MoveRetry>,
    pub(super) next_id: u64,
}

impl MoveBudget {
    pub(super) fn reset(&mut self) {
        self.window_end = None;
        self.count = 0;
        self.pending = None;
        // Keep next_id: a queued callback can outlive a hide/show cycle.
    }

    pub(super) fn request(&mut self, now: Instant) -> MoveDecision {
        if self.window_end.is_some_and(|end| now >= end) {
            // A normal move can beat a delayed callback to the next window.
            // Invalidate it before entering the re-entrant SetWindowPos.
            self.reset();
        }
        let deadline = *self
            .window_end
            .get_or_insert_with(|| now + Duration::from_secs(1));
        if self.count < MAX_MOVES_PER_SECOND {
            self.count += 1;
            return MoveDecision::Apply;
        }
        if self.pending.is_some() {
            return MoveDecision::Coalesced;
        }
        let retry = MoveRetry {
            deadline,
            id: self.next_id,
        };
        self.next_id = self.next_id.wrapping_add(1);
        self.pending = Some(retry);
        MoveDecision::Schedule(retry)
    }

    #[cfg(windows)]
    pub(super) fn take_retry(&mut self, retry: MoveRetry) -> bool {
        if self.pending != Some(retry) {
            return false;
        }
        self.pending = None;
        true
    }
}

/// Expanded strip height: the bar plus the popover panel. The collapsed bar
/// scales with the window height instead of using one fixed height. Mirrors
/// `--ov-bar-h` / `--ov-panel-h` in src/controls/overlay.css; those formulas
/// must stay in sync with [`collapsed_height`] and this constant.
pub(super) const EXPANDED_HEIGHT: f64 = 352.0;

/// The collapsed transport bar in logical pixels. It grows continuously from
/// 64px in a 430px-tall window to 72px at 900px and above, so the bar follows
/// the window instead of landing on fixed steps.
fn collapsed_height(window_height: u32, scale: f64) -> f64 {
    let logical_height = if scale > 0.0 {
        window_height as f64 / scale
    } else {
        0.0
    };
    let t = ((logical_height - 430.0) / (900.0 - 430.0)).clamp(0.0, 1.0);
    64.0 + (72.0 - 64.0) * t
}

/// Logical (CSS px) size of the top-left return/logo strip. The region only
/// exposes this corner, not a full-width band, so clicks on the rest of the
/// video's top edge still reach the video.
const TOP_BAND_HEIGHT: f64 = 88.0;
const TOP_BAND_MAX_WIDTH: f64 = 620.0;

/// Physical-pixel extents of the two strips the window region exposes: the
/// top-left return/logo corner and the bottom transport surface. An expanded
/// overlay grows only the bottom strip (the track popover sits above the bar).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct Bands {
    pub(super) top_width: u32,
    pub(super) top_height: u32,
    pub(super) bottom_height: u32,
}

pub(super) fn compute_geometry(
    client_origin: PhysicalPosition<i32>,
    outer_top: i32,
    scale: f64,
    sync: &VideoSync,
) -> (i32, i32, u32, u32) {
    compute_geometry_with_margin(client_origin, outer_top, scale, sync, overlay_margin(scale))
}

/// `compute_geometry` with an explicit margin, so both layouts are testable
/// without touching the environment of the test process.
pub(super) fn compute_geometry_with_margin(
    client_origin: PhysicalPosition<i32>,
    outer_top: i32,
    scale: f64,
    sync: &VideoSync,
    margin: i32,
) -> (i32, i32, u32, u32) {
    // The window covers the whole video rectangle. The main window's resize
    // band is handled by the HTML edge handles in the controls page, which
    // start a native resize of the main window; the overlay itself stays
    // full-bleed so the bar has no visible gutter.
    let x = client_origin.x + (sync.x * scale).round() as i32;
    let video_top = client_origin.y + (sync.y * scale).round() as i32;
    let width = (sync.w * scale).round().max(1.0) as u32;
    let video_bottom = video_top + (sync.h * scale).round().max(0.0) as i32;
    // Cover the whole video rectangle: the top-left return/logo strip and the
    // bottom transport surface are two regions of the same window, so the
    // top-left corner finally has a window to draw in. Never above the main
    // window and never outside its bottom edge; on a short window the surface
    // shrinks instead of hanging outside the video.
    let y = if margin > 0 {
        // Margin layout: lift the window so its non-client area sits above the
        // video rectangle and outside the region. The bottom edge stays where
        // it was, so only the height grows, by exactly this margin.
        video_top - margin
    } else {
        video_top.max(outer_top)
    };
    let bottom = video_bottom.max(y + 1);
    let height = (bottom - y).max(1) as u32;
    (x, y, width, height)
}

/// Extents of the two strips the window region exposes. The bottom strip is
/// the bar, or the bar plus the track-popover area while a menu is open; the
/// top strip is the return/logo corner. Never larger than the window.
pub(super) fn active_bands(window_width: u32, window_height: u32, scale: f64, expanded: bool) -> Bands {
    let bottom = if expanded {
        (EXPANDED_HEIGHT * scale).round().max(1.0) as u32
    } else {
        (collapsed_height(window_height, scale) * scale).round().max(1.0) as u32
    }
    .min(window_height);
    let top_height = ((TOP_BAND_HEIGHT * scale).round().max(1.0) as u32).min(window_height);
    let top_width = ((TOP_BAND_MAX_WIDTH * scale).round().max(1.0) as u32).min(window_width);
    Bands {
        top_width,
        top_height,
        bottom_height: bottom,
    }
}
