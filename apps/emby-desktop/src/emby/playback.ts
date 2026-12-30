import {
  describeEmbyError,
  embyErrorReason,
  embyItem,
  embyReportPlayback,
  withTimeout,
} from "./client";
import type { EmbyPlaybackEvent } from "./client";
import type { EmbyPlaybackTarget, EmbySession } from "./contract";
import type { PlayerSnapshot } from "../player/contract";

type PlaybackReportRequest = Parameters<typeof embyReportPlayback>[0];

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
  private speed = 1;
  private audioStreamIndex: number | null = null;
  private subtitleStreamIndex: number | null = null;

  constructor(private readonly target: EmbyPlaybackTarget) {}

  private send(event: EmbyPlaybackEvent): void {
    const request = this.report(event);
    // A stop report is written before it is sent so a crash or a closed
    // window cannot lose it; it is removed only after the server accepted it.
    const queued = event === "stop" || event === "ended" ? this.persist(request) : null;
    pending = pending.then(async () => {
      if (this.generation !== generation) return;
      try {
        await withTimeout(embyReportPlayback(request));
        if (queued) forgetPending(queued.key, queued.capturedAt);
      } catch (reason) {
        console.warn(`[emby] playback ${event} report failed: ${describeEmbyError(reason, "unknown error")}`);
      }
    });
  }

  private report(event: EmbyPlaybackEvent): PlaybackReportRequest {
    const positionSeconds = Number.isFinite(this.position) ? Math.max(0, this.position) : 0;
    return {
      itemId: this.target.itemId,
      ...(this.target.mediaSourceId ? { mediaSourceId: this.target.mediaSourceId } : {}),
      ...(this.target.playSessionId ? { playSessionId: this.target.playSessionId } : {}),
      positionSeconds,
      paused: this.paused,
      muted: this.muted,
      event,
      playMethod: this.target.playMethod ?? "DirectStream",
      ...(Number.isFinite(this.speed) ? { playbackRate: this.speed } : {}),
      ...(this.audioStreamIndex !== null ? { audioStreamIndex: this.audioStreamIndex } : {}),
      ...(this.subtitleStreamIndex !== null ? { subtitleStreamIndex: this.subtitleStreamIndex } : {}),
    };
  }

  private persist(request: PlaybackReportRequest): { key: string; capturedAt: number } | null {
    // Older backends and tests may not carry the session; the report itself
    // is still sent, just not queued for a later replay.
    if (!this.target.serverUrl || !this.target.userId) return null;
    const key = pendingKey(request);
    const capturedAt = Date.now();
    const entries = readPending().filter((entry) => entry.key !== key);
    entries.unshift({
      key,
      serverUrl: this.target.serverUrl,
      userId: this.target.userId,
      capturedAt,
      request,
    });
    writePending(entries.slice(0, MAX_PENDING));
    return { key, capturedAt };
  }

  /** Called only with snapshots belonging to this open. Ignore the native
   * shutdown's idle/zero snapshot: the close handler needs the last real time. */
  observe(snapshot: PlayerSnapshot): void {
    if (this.stopped || this.generation !== generation) return;
    const { status } = snapshot;
    if (status !== "playing" && status !== "paused" && status !== "ended") return;
    this.position = snapshot.positionSeconds;
    this.muted = snapshot.muted;
    if (Number.isFinite(snapshot.speed)) this.speed = snapshot.speed;
    this.audioStreamIndex = snapshot.audioStreamIndex ?? null;
    this.subtitleStreamIndex = snapshot.subtitleStreamIndex ?? null;
    if (status === "ended") {
      // A natural end must mark the item watched: servers compare the final
      // position with RunTimeTicks, so report at least the duration.
      if (Number.isFinite(snapshot.durationSeconds) && snapshot.durationSeconds > this.position) {
        this.position = snapshot.durationSeconds;
      }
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

// ---------------------------------------------------------------------------
// Pending stopped reports
//
// A stop report that never reached the server (crash, window closed, network
// loss) is replayed on the next signed-in boot/login for the same server and
// user. Only stop/ended reports are kept; progress reports are not.
// ---------------------------------------------------------------------------

const PENDING_KEY = "emby.pendingPlaybackReports";
const MAX_PENDING = 20;
const PENDING_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
/** LastPlayedDate on the server may trail our stop timestamp by a little. */
const LAST_PLAYED_TOLERANCE_MS = 2000;

interface PendingReport {
  /** `itemId|playSessionId`; the dedupe key. */
  key: string;
  serverUrl: string;
  userId: string;
  /** Epoch milliseconds when the player stopped. */
  capturedAt: number;
  request: PlaybackReportRequest;
}

function pendingKey(request: PlaybackReportRequest): string {
  return `${request.itemId}|${request.playSessionId ?? ""}`;
}

/** `null` when localStorage is unavailable (Node tests, disabled storage). */
function pendingStorage(): Storage | null {
  try {
    return typeof window !== "undefined" && window.localStorage ? window.localStorage : null;
  } catch {
    return null;
  }
}

function readPending(): PendingReport[] {
  const storage = pendingStorage();
  if (!storage) return [];
  try {
    const raw = storage.getItem(PENDING_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter(isPendingReport) : [];
  } catch {
    return [];
  }
}

function isPendingReport(value: unknown): value is PendingReport {
  if (typeof value !== "object" || value === null) return false;
  const entry = value as Partial<PendingReport>;
  return (
    typeof entry.key === "string" &&
    typeof entry.serverUrl === "string" &&
    typeof entry.userId === "string" &&
    typeof entry.capturedAt === "number" &&
    typeof entry.request === "object" &&
    entry.request !== null
  );
}

function writePending(entries: PendingReport[]): void {
  const storage = pendingStorage();
  if (!storage) return;
  try {
    if (entries.length === 0) storage.removeItem(PENDING_KEY);
    else storage.setItem(PENDING_KEY, JSON.stringify(entries));
  } catch {
    console.warn("[emby] could not persist pending playback reports");
  }
}

function forgetPending(key: string, capturedAt: number): void {
  const entries = readPending();
  const remaining = entries.filter(
    (entry) => !(entry.key === key && entry.capturedAt === capturedAt),
  );
  if (remaining.length !== entries.length) writePending(remaining);
}

let replaying = false;

/**
 * Replays stopped reports queued by earlier playbacks of this server and user.
 * Runs in the background after login/boot; failures keep the entries for the
 * next launch.
 */
export async function replayPendingPlaybackReports(
  session: Pick<EmbySession, "serverUrl" | "userId">,
): Promise<void> {
  if (replaying) return;
  const entries = readPending();
  if (entries.length === 0) return;
  replaying = true;
  try {
    for (const entry of entries) {
      if (entry.serverUrl !== session.serverUrl || entry.userId !== session.userId) continue;
      if (Date.now() - entry.capturedAt > PENDING_MAX_AGE_MS) {
        forgetPending(entry.key, entry.capturedAt);
        continue;
      }
      let lastPlayedDate: string | null | undefined;
      try {
        const item = await embyItem(entry.request.itemId);
        lastPlayedDate = item.userData.lastPlayedDate;
      } catch (reason) {
        const kind = embyErrorReason(reason);
        if (kind === "not_found" || kind === "invalid_request") {
          // Deleted item (404) or an unusable queued entry: drop it.
          forgetPending(entry.key, entry.capturedAt);
          continue;
        }
        // Network/server/auth trouble: keep everything for the next launch.
        return;
      }
      if (lastPlayedDate) {
        const playedAt = Date.parse(lastPlayedDate);
        // A newer play already reached the server; this queued stop is stale.
        if (Number.isFinite(playedAt) && playedAt >= entry.capturedAt - LAST_PLAYED_TOLERANCE_MS) {
          forgetPending(entry.key, entry.capturedAt);
          continue;
        }
      }
      try {
        await withTimeout(embyReportPlayback(entry.request));
        forgetPending(entry.key, entry.capturedAt);
      } catch (reason) {
        console.warn(
          `[emby] queued playback report failed: ${describeEmbyError(reason, "unknown error")}`,
        );
        // Keep the entry; stop the batch so a dead server is not retried once
        // per entry.
        return;
      }
    }
  } catch (reason) {
    console.warn(`[emby] playback report replay failed: ${describeEmbyError(reason, "unknown error")}`);
  } finally {
    replaying = false;
  }
}
