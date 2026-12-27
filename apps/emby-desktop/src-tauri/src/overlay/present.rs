//! Geometry application and visibility: turn the reported video rectangle into
//! the controls window size, position and region, and show or hide it.

use std::sync::atomic::Ordering;
use std::time::Instant;

use tauri::{AppHandle, Manager, WebviewWindow};

use super::chrome::reassert_controls_chrome;
use super::geometry::{
    active_bands, build_region_rects, compute_geometry, geometry_needs_move, overlay_margin, Bands,
    MoveDecision,
};
#[cfg(any(windows, test))]
use super::geometry::MoveRetry;
use super::state::{OverlayState, UiMode};
use super::window::{apply_bounds, apply_region, show_controls};
#[cfg(windows)]
use super::window::{controls_hwnd, window_rect};
#[cfg(windows)]
use super::diag;
use super::{log_diag, CONTROLS_LABEL, MAIN_LABEL, WARMUP_FALLBACK};

impl OverlayState {
    // ---- geometry / visibility ---------------------------------------------

    /// Only the still-exhausted window can own this ticket. At its deadline
    /// `present` can either do nothing or charge a fresh budget, never re-arm
    /// the exhausted one. Do not consume a newer window's ticket on late delivery.
    #[cfg(any(windows, test))]
    pub(super) fn take_move_retry(&self, retry: MoveRetry, now: Instant) -> bool {
        let mut inner = self.lock();
        if now < retry.deadline || !inner.move_budget.take_retry(retry) {
            return false;
        }
        !self.wake_stop.load(Ordering::SeqCst)
            && !inner.applying_geometry
            && !inner.suspended
            && inner.controls_shown
            && inner.mode == UiMode::Player
            && inner
                .sync
                .is_some_and(|sync| sync.visible && sync.w > 0.0 && sync.h > 0.0)
    }

    #[cfg(windows)]
    fn schedule_move_retry(app: &AppHandle, retry: MoveRetry) {
        let app = app.clone();
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep_until(retry.deadline.into()).await;
            let Some(state) = app.try_state::<OverlayState>() else {
                return;
            };
            if state.lock().move_budget.pending != Some(retry) {
                return;
            }
            let for_main = app.clone();
            if let Err(err) = app.run_on_main_thread(move || {
                let Some(state) = for_main.try_state::<OverlayState>() else {
                    return;
                };
                // Re-check after queueing. Never replay a captured rectangle:
                // present reads the current sync, origin, DPI and clipping state.
                if state.take_move_retry(retry, Instant::now()) {
                    if let Err(err) = state.present(&for_main) {
                        eprintln!("[overlay] trailing move failed: {err}");
                    }
                }
            }) {
                state.lock().move_budget.take_retry(retry);
                eprintln!("[overlay] could not post trailing move: {err}");
            }
        });
    }

    /// Move the controls window to `geometry`, never holding the state lock
    /// across a Win32 call.
    ///
    /// With the margin layout this is where the anti-oscillation guards live:
    /// a relocation budget (`MAX_MOVES_PER_SECOND`) and the `applying_geometry`
    /// flag, which is set for the duration of the move so any window event the
    /// move itself causes is dropped instead of moving the window again.
    /// Every move is logged with its before/after rectangle while the layout is
    /// switched on.
    fn apply_geometry(
        &self,
        controls: &WebviewWindow,
        geometry: (i32, i32, u32, u32),
        margin: i32,
    ) -> Result<(), String> {
        if margin > 0 {
            let now = Instant::now();
            let decision = {
                let mut inner = self.lock();
                let decision = inner.move_budget.request(now);
                if decision == MoveDecision::Apply {
                    inner.applying_geometry = true;
                }
                decision
            };
            if decision != MoveDecision::Apply {
                #[cfg(windows)]
                if let MoveDecision::Schedule(retry) = decision {
                    Self::schedule_move_retry(controls.app_handle(), retry);
                }
                log_diag(&format!(
                    "geometry move skipped: reason=budget-per-second target={geometry:?}"
                ));
                return Ok(());
            }
            #[cfg(windows)]
            let before = controls_hwnd(controls).ok().and_then(window_rect);
            let result = apply_bounds(controls, geometry);
            // Clear the guard before propagating any error: leaving it set would
            // block every later present.
            self.lock().applying_geometry = false;
            result?;
            #[cfg(windows)]
            if let Ok(hwnd) = controls_hwnd(controls) {
                diag::write(&format!(
                    "geometry move: reason=present target={geometry:?} before={before:?} after={:?}",
                    window_rect(hwnd)
                ));
            }
        } else {
            // Default path: same single SetWindowPos as before the feature.
            apply_bounds(controls, geometry)?;
        }
        self.lock().last_geometry = Some(geometry);
        Ok(())
    }

    /// Position the controls window, showing it once when the video becomes
    /// visible. Sync commands and window events are already on the Tauri main
    /// thread; the warm-up fallback and trailing move must post themselves here.
    pub(super) fn present(&self, app: &AppHandle) -> Result<(), String> {
        if self.wake_stop.load(Ordering::SeqCst) {
            return Ok(());
        }
        // Feedback-loop guard: a window event that arrives while we are inside
        // `SetWindowPos` must not start another placement. Only active while the
        // margin layout is on; `EMBY_TOP_MARGIN=0` disables both.
        if overlay_margin(1.0) > 0 && self.lock().applying_geometry {
            log_diag("geometry: re-entrant present dropped (applying_geometry)");
            return Ok(());
        }
        let (mode, sync, expanded, extras, shown, suspended) = {
            let inner = self.lock();
            (
                inner.mode,
                inner.sync,
                inner.expanded,
                inner.extra_rects.clone(),
                inner.controls_shown,
                inner.suspended,
            )
        };

        if mode != UiMode::Player || suspended {
            // A fullscreen transition hides the surface for its whole duration:
            // an owned window surviving a monitor/DWM change is one of the
            // triggers that makes Windows drop the borderless-fullscreen
            // optimization. Late `video_sync`/resize events must not re-show it.
            self.hide(app);
            return Ok(());
        }
        let Some(sync) = sync else {
            self.hide(app);
            return Ok(());
        };
        // `visible == false` means the page left the video (stop / unmount);
        // only then is the overlay hidden. A zero-size rect is treated the same
        // way because there is nothing sensible to position against.
        if !sync.visible || sync.w <= 0.0 || sync.h <= 0.0 {
            self.hide(app);
            return Ok(());
        }

        let Some(main) = app.get_webview_window(MAIN_LABEL) else {
            self.hide(app);
            return Ok(());
        };
        let Some(controls) = app.get_webview_window(CONTROLS_LABEL) else {
            // Creation failed during setup; the library UI still works.
            return Ok(());
        };

        // The page's `devicePixelRatio` is the single source for the video
        // rect, the margin and the bands. Asking the window for scale_factor
        // separately made the two sides round differently during a DPI change.
        let scale = if sync.dpr.is_finite() && sync.dpr > 0.0 {
            sync.dpr
        } else {
            1.0
        };
        let client_origin = main
            .inner_position()
            .map_err(|err| format!("inner position: {err}"))?;
        let outer_top = main
            .outer_position()
            .map_err(|err| format!("outer position: {err}"))?
            .y;
        // The window keeps the expanded size; opening or closing a menu only
        // changes the window region (the visible, hit-testable bottom strip),
        // so the webview is never resized and cannot show a stale frame.
        let margin = overlay_margin(scale);
        let geometry = compute_geometry(client_origin, outer_top, scale, &sync);
        let bands = active_bands(geometry.2, geometry.3, scale, expanded);

        let geometry_changed = {
            let inner = self.lock();
            // With the margin layout a sub-pixel wobble is not a reason to move:
            // `geometry_needs_move` only reports a change beyond the slack.
            if margin > 0 {
                geometry_needs_move(inner.last_geometry, geometry)
            } else {
                inner.last_geometry != Some(geometry)
            }
        };
        if geometry_changed {
            self.apply_geometry(&controls, geometry, margin)?;
        }
        let applied = {
            let inner = self.lock();
            inner.last_geometry.unwrap_or(geometry)
        };
        let video_rect = (
            applied.0,
            applied.1.saturating_add(margin),
            applied.2,
            applied.3.saturating_sub(margin.max(0) as u32),
        );
        self.lock().last_video_rect = Some(video_rect);
        // Use actual window dimensions after a throttled move, and keep this
        // same rectangle list for SetWindowRgn and the native stage hit test.
        let region_rects = build_region_rects(applied.2, applied.3, bands, margin, scale, &extras);
        let region_changed = self.lock().last_region_rects.as_ref() != Some(&region_rects);
        if region_changed {
            apply_region(&controls, applied.2, applied.3, &region_rects)?;
            let mut inner = self.lock();
            inner.last_bands = Some(bands);
            inner.last_region_rects = Some(region_rects);
        }

        if !shown {
            // First show in this playback: expose the full-height surface for
            // one moment while the bar is still faded out, so the first menu
            // does not pay for allocating the taller window surface (that used
            // to flash).
            //
            // The collapse is event driven: `warmup_pending` is cleared by the
            // next state change the page makes (`overlay_set_interactive` /
            // `overlay_set_expanded`), which always follows the show because the
            // page owns the auto-hide timer. The 220 ms sleep this replaces fired
            // whether or not the page had settled, so a bar that the user was
            // already interacting with could be clipped mid-gesture.
            // With the margin layout the warm-up surface stops at the margin
            // too, or the non-client area is exposed exactly while the window
            // is being shown for the first time. Without the margin this is
            // the previous full-height region unchanged.
            let exposed_height = geometry.3.saturating_sub(margin.max(0) as u32);
            let full = Bands {
                top_width: geometry.2,
                top_height: exposed_height,
                bottom_height: exposed_height,
            };
            let full_rects = build_region_rects(geometry.2, geometry.3, full, margin, scale, &[]);
            apply_region(&controls, geometry.2, geometry.3, &full_rects)?;
            {
                let mut inner = self.lock();
                inner.last_bands = Some(full);
                inner.last_region_rects = Some(full_rects);
            }
            show_controls(&controls)?;
            // Every show composes the frame again. The caption is intermittent,
            // so "once per playback" would be a bet; a full-height region
            // plus a show is one repaint, which is the cheapest guarantee that
            // the first visible frame of this show carries no stale caption.
            let shown_signature = format!("{}x{} full", geometry.2, geometry.3);
            self.force_frame_if_changed(&controls, full, &shown_signature, "show");
            {
                let mut inner = self.lock();
                inner.controls_shown = true;
                inner.warmup_pending = true;
                // `show()` can rewrite the ex-style from Tauri's window flags,
                // so the click-through state is re-applied once afterwards
                // instead of being repaired after every show/hide.
                // `cursor_ignored` is marked unknown first so the current state
                // is really pushed.
                inner.cursor_ignored = None;
            }
            self.apply_click_through(&controls);
            // Fallback only, for a page that never reports its state back (a
            // dead webview): the surface must not stay full-height forever.
            let app = app.clone();
            std::thread::spawn(move || {
                std::thread::sleep(WARMUP_FALLBACK);
                let app_for_state = app.clone();
                if let Err(err) = app.run_on_main_thread(move || {
                    let Some(state) = app_for_state.try_state::<OverlayState>() else {
                        return;
                    };
                    if !state.lock().warmup_pending {
                        return;
                    }
                    if let Err(err) = state.present(&app_for_state) {
                        eprintln!("[overlay] warm-up fallback failed: {err}");
                    }
                }) {
                    eprintln!("[overlay] could not post warm-up fallback: {err}");
                }
            });
        } else if region_changed {
            // The same guarantee for a region that changes while the window is
            // already up (menu open/close, warm-up collapsing back to the bar):
            // compose it once for this distinct region before it is seen.
            let signature = format!(
                "{}x{} top={}x{} bottom={}",
                geometry.2, geometry.3, bands.top_width, bands.top_height, bands.bottom_height
            );
            self.force_frame_if_changed(&controls, bands, &signature, "region");
        }
        Ok(())
    }

    pub(super) fn hide(&self, app: &AppHandle) {
        // No overlay means no video rectangle to wake against. The next
        // `present` captures it again.
        let was_shown = {
            let mut inner = self.lock();
            inner.last_video_rect = None;
            // Never throttle the next playback or fullscreen resume on the old
            // drag's budget, nor let its queued present touch the next show.
            inner.move_budget.reset();
            let shown = inner.controls_shown;
            inner.controls_shown = false;
            // A hidden window cannot be warmed up; the next show arms it again.
            // Without this the fallback thread could re-present a window the
            // page already left.
            inner.warmup_pending = false;
            // The next show has to compose the frame again (see
            // `force_frame_if_changed`).
            inner.forced_region = None;
            shown
        };
        if !was_shown {
            return;
        }
        if let Some(controls) = app.get_webview_window(CONTROLS_LABEL) {
            if let Err(err) = controls.hide() {
                eprintln!("[overlay] could not hide controls: {err}");
            } else {
                eprintln!("[overlay] controls hidden");
                // `hide` rewrites the style from tao's flags just like `show`;
                // strip now so the next `present` cannot expose a caption that
                // was silently re-added while the window was invisible.
                reassert_controls_chrome(&controls);
            }
            // The hidden window keeps its ex-style; mark the click-through
            // state unknown so the next show re-applies it.
            self.lock().cursor_ignored = None;
        }
    }

    /// Fullscreen transition: really hide the owned window (not just stop
    /// presenting it) and keep it hidden until [`Self::resume`].
    pub fn suspend(&self, app: &AppHandle) {
        let was_shown = self.lock().controls_shown;
        if !was_shown && self.lock().suspended {
            return;
        }
        self.lock().suspended = true;
        eprintln!("[overlay] suspend (fullscreen transition)");
        self.hide(app);
    }

    /// Leave the fullscreen transition and re-present at the last known rect.
    pub fn resume(&self, app: &AppHandle) {
        let was_suspended = {
            let mut inner = self.lock();
            let was = inner.suspended;
            inner.suspended = false;
            // The window was hidden with `hide()`, which already cleared
            // `cursor_ignored`; nothing else to reset.
            was
        };
        if !was_suspended {
            return;
        }
        eprintln!("[overlay] resume");
        if let Err(err) = self.present(app) {
            eprintln!("[overlay] could not re-present controls after fullscreen: {err}");
        }
    }
}
