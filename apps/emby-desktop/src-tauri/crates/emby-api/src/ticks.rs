//! Emby tick conversions.
//!
//! Emby measures time in 100-nanosecond ticks: one second is 10,000,000 ticks.

/// Number of Emby ticks in one second.
pub const TICKS_PER_SECOND: i64 = 10_000_000;

/// Converts seconds to Emby ticks. Negative, NaN and infinite values become 0
/// so a bad position from the player cannot overflow `PositionTicks`.
pub fn seconds_to_ticks(seconds: f64) -> i64 {
    if !seconds.is_finite() || seconds <= 0.0 {
        return 0;
    }
    // `as i64` saturates on overflow (Rust >= 1.45).
    (seconds * TICKS_PER_SECOND as f64).round() as i64
}

/// Converts Emby ticks to fractional seconds.
pub fn ticks_to_seconds(ticks: i64) -> f64 {
    ticks as f64 / TICKS_PER_SECOND as f64
}
