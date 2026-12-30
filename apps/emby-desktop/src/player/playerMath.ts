/** Pure player-value helpers shared by the player page and the controls window. */

export const SPEED_MIN = 0.5;
export const SPEED_MAX = 3;
export const SPEED_STEP = 0.25;
export const SPEED_OPTIONS = [0.5, 0.75, 1, 1.25, 1.5, 2, 3] as const;

export const DELAY_MIN = -10;
export const DELAY_MAX = 10;
export const DELAY_STEP = 0.1;

export function clampSpeed(value: number): number {
  if (!Number.isFinite(value)) return 1;
  // Avoid accumulating floating point noise from repeated 0.25 steps.
  const rounded = Math.round(value / SPEED_STEP) * SPEED_STEP;
  return Math.min(SPEED_MAX, Math.max(SPEED_MIN, Number(rounded.toFixed(2))));
}

export function stepSpeed(current: number, delta: number): number {
  return clampSpeed((Number.isFinite(current) ? current : 1) + delta);
}

/** "1×", "1.25×", "0.75×". */
export function formatSpeed(speed: number): string {
  const safe = clampSpeed(speed);
  return `${Number(safe.toFixed(2))}×`;
}

export function clampDelay(seconds: number): number {
  if (!Number.isFinite(seconds)) return 0;
  return Math.min(DELAY_MAX, Math.max(DELAY_MIN, Number(seconds.toFixed(1))));
}

export function stepDelay(current: number, delta: number): number {
  return clampDelay((Number.isFinite(current) ? current : 0) + delta);
}

/** "+0.2 秒" / "-0.1 秒" / "0.0 秒". */
export function formatDelay(seconds: number): string {
  const safe = clampDelay(seconds);
  const text = Math.abs(safe).toFixed(1);
  if (safe > 0) return `+${text} 秒`;
  if (safe < 0) return `-${text} 秒`;
  return `0.0 秒`;
}

/** "m:ss" or "h:mm:ss" (matches the controls' clock). */
export function formatTime(seconds: number): string {
  const safe = Math.max(0, Math.floor(seconds));
  const hours = Math.floor(safe / 3600);
  const minutes = Math.floor((safe % 3600) / 60);
  const remaining = safe % 60;
  return hours > 0
    ? `${hours}:${String(minutes).padStart(2, "0")}:${String(remaining).padStart(2, "0")}`
    : `${minutes}:${String(remaining).padStart(2, "0")}`;
}

/** Step the current chapter by one, keeping the same "seek to its start" rule. */
export function chapterTarget(
  chapters: ReadonlyArray<{ seconds: number; title: string }>,
  positionSeconds: number,
  delta: -1 | 1,
): { seconds: number; title: string } | null {
  if (chapters.length === 0) return null;
  const ordered = chapters
    .map((chapter, index) => ({ chapter, index }))
    .filter(({ chapter }) => Number.isFinite(chapter.seconds))
    .sort((a, b) => a.chapter.seconds - b.chapter.seconds);
  if (ordered.length === 0) return null;
  let current = -1;
  for (let index = 0; index < ordered.length; index += 1) {
    if (ordered[index].chapter.seconds <= positionSeconds + 0.5) current = index;
    else break;
  }
  if (delta < 0) {
    // Inside a chapter: go to its start first, then to the previous chapter.
    const index =
      current >= 0 && positionSeconds - ordered[current].chapter.seconds > 1
        ? current
        : current - 1;
    return index >= 0 ? ordered[index].chapter : null;
  }
  const next = current + 1;
  return next < ordered.length ? ordered[next].chapter : null;
}
