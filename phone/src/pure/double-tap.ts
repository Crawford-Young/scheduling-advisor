const DOUBLE_TAP_MS = 400

/**
 * A tap that comes sooner after another, or after what that one opened, is the second half of a
 * double tap: by then another button can be in the same place, as "Skip" is after "Set done".
 */
export function isDoubleTap(beforeMs: number, nowMs: number): boolean {
  const sinceMs = nowMs - beforeMs
  return sinceMs >= 0 && sinceMs < DOUBLE_TAP_MS
}
