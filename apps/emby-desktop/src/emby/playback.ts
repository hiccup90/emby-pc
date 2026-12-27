import { describeEmbyError, embyReportPlayback, withTimeout } from "./client";
import type { EmbyPlaybackEvent } from "./client";
import type { EmbyPlaybackTarget } from "./contract";
import type { PlayerSnapshot } from "../player/contract";

// The main window owns a single player. Keep reports in order across episode
// changes, and never submit queued work using the next user's credentials.
let generation = 0;
let pending = Promise.resolve();
let active: PlaybackReports | null = null;

export function clearPlaybackReports(): void {
  generation++;
  active = null;
  pending = Promise.resolve();
}

export function finishPlayback(): Promise<void> {
  active?.stop();
  return pending;
}

/** A stalled server must not block window destruction indefinitely. */
export async function flushPlaybackOnClose(): Promise<void> {
  try {
    await withTimeout(finishPlayback(), 1500);
  } catch {
    console.warn("[emby] closing before playback reports finished");
  }
}

/** One lifecycle per open, including a replay of the same Emby item. */
export class PlaybackReports {
  private readonly generation = generation;
  private started = false;
  private stopped = false;
  private paused = false;
  private muted = false;
  private position = 0;

  constructor(private readonly target: EmbyPlaybackTarget) {}

  private send(event: EmbyPlaybackEvent): void {
    const positionSeconds = Number.isFinite(this.position) ? Math.max(0, Math.round(this.position)) : 0;
    const paused = this.paused;
    const muted = this.muted;
    pending = pending.then(async () => {
      if (this.generation !== generation) return;
      try {
        await withTimeout(embyReportPlayback({
          itemId: this.target.itemId,
          ...(this.target.mediaSourceId ? { mediaSourceId: this.target.mediaSourceId } : {}),
          ...(this.target.playSessionId ? { playSessionId: this.target.playSessionId } : {}),
          positionSeconds,
          paused,
          muted,
          event,
        }));
      } catch (reason) {
        console.warn(`[emby] playback ${event} report failed: ${describeEmbyError(reason, "unknown error")}`);
      }
    });
  }

  /** Called only with snapshots belonging to this open. Ignore the native
   * shutdown's idle/zero snapshot: the close handler needs the last real time. */
  observe(snapshot: PlayerSnapshot): void {
    if (this.stopped || this.generation !== generation) return;
    const { status } = snapshot;
    if (status !== "playing" && status !== "paused" && status !== "ended") return;
    this.position = snapshot.positionSeconds;
    this.muted = snapshot.muted;
    if (status === "ended") {
      this.stop("ended");
      return;
    }
    const wasPaused = this.paused;
    this.paused = status === "paused";
    if (!this.started) {
      this.started = true;
      active = this;
      this.send("start");
    } else if (wasPaused !== this.paused) {
      this.send(this.paused ? "pause" : "unpause");
    }
  }

  progress(): void {
    if (active === this && !this.paused) this.send("progress");
  }

  seek(seconds: number): void {
    if (active !== this) return;
    this.position = seconds;
    this.send("seek");
  }

  stop(event: "stop" | "ended" = "stop"): void {
    if (this.stopped) return;
    this.stopped = true;
    if (active !== this) return;
    if (this.generation !== generation) return;
    active = null;
    this.send(event);
  }
}
