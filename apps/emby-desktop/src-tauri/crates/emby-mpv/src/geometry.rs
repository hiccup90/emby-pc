//! CSS-pixel → physical-pixel placement math for the embedded video window.
//!
//! The webview sends a rectangle in CSS pixels plus `devicePixelRatio`. The
//! Win32 child window needs physical pixels. Both edges are rounded
//! independently (`left = round(x * dpr)`, `right = round((x + w) * dpr)`) so
//! a fractional offset does not accumulate into a shrinking/overlapping
//! rectangle, then the result is clamped to the parent client area.

use crate::types::VideoSync;

/// Physical-pixel rectangle ready for `SetWindowPos` (width/height > 0).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PixelRect {
    pub left: i32,
    pub top: i32,
    pub width: i32,
    pub height: i32,
}

impl PixelRect {
    pub fn right(&self) -> i32 {
        self.left.saturating_add(self.width)
    }

    pub fn bottom(&self) -> i32 {
        self.top.saturating_add(self.height)
    }
}

/// Convert a `VideoSync` into a drawable rectangle.
///
/// Returns `None` when the host must be hidden: `visible == false`, a
/// non-positive/invalid size or DPR, a degenerate client area, or a rectangle
/// that lies completely outside the client area after clamping.
pub fn resolve_placement(sync: &VideoSync, client_width: i32, client_height: i32) -> Option<PixelRect> {
    if !sync.visible {
        return None;
    }
    if client_width <= 0 || client_height <= 0 {
        return None;
    }
    if !sync.x.is_finite()
        || !sync.y.is_finite()
        || !sync.w.is_finite()
        || !sync.h.is_finite()
        || !sync.dpr.is_finite()
    {
        return None;
    }
    if sync.w <= 0.0 || sync.h <= 0.0 || sync.dpr <= 0.0 {
        return None;
    }

    let left = round_to_i32(sync.x * sync.dpr);
    let right = round_to_i32((sync.x + sync.w) * sync.dpr);
    let top = round_to_i32(sync.y * sync.dpr);
    let bottom = round_to_i32((sync.y + sync.h) * sync.dpr);

    let left = left.clamp(0, client_width);
    let right = right.clamp(0, client_width);
    let top = top.clamp(0, client_height);
    let bottom = bottom.clamp(0, client_height);

    let width = right - left;
    let height = bottom - top;
    if width <= 0 || height <= 0 {
        return None;
    }

    Some(PixelRect {
        left,
        top,
        width,
        height,
    })
}

/// `f64::round` (half away from zero) with saturation instead of UB/wrapping
/// casts for out-of-range values.
fn round_to_i32(value: f64) -> i32 {
    let rounded = value.round();
    if rounded >= i32::MAX as f64 {
        i32::MAX
    } else if rounded <= i32::MIN as f64 {
        i32::MIN
    } else {
        rounded as i32
    }
}
