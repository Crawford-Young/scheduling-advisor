// Pure rotation for the quote line's quotes (cybond-specs#35): a seeded shuffle that
// shows every line once before any repeats, reshuffles per cycle, and never shows
// the same line twice in a row across a cycle boundary. The seed is picked once
// per browser session (in an effect, never during render), so each session opens
// somewhere else while a reload resumes where it was.

/** Where a session is: its seed, how many full passes it has made, and the step within this one. */
export interface QuoteRotation {
  readonly seed: number
  readonly cycle: number
  readonly position: number
}

/** Seeds are unsigned 32-bit integers: [0, 2^32). */
export const SEED_RANGE = 2 ** 32

// mulberry32 (public-domain PRNG): small, fast and good enough to shuffle a list.
const MULBERRY_INCREMENT = 0x6d2b79f5
const MULBERRY_SHIFT_A = 15
const MULBERRY_SHIFT_B = 7
const MULBERRY_SHIFT_C = 14
const MULBERRY_ODD_MIX = 61
// The golden-ratio constant spreads consecutive cycles of one seed far apart.
const CYCLE_SEED_STEP = 0x9e3779b9
// Below this length a shuffle cannot avoid a back-to-back repeat at the cycle
// boundary on its own, so short lists keep their natural order.
const MIN_SHUFFLE_LENGTH = 3

function mulberry32(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + MULBERRY_INCREMENT) >>> 0
    let mixed = state
    mixed = Math.imul(mixed ^ (mixed >>> MULBERRY_SHIFT_A), mixed | 1)
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> MULBERRY_SHIFT_B), mixed | MULBERRY_ODD_MIX)
    return ((mixed ^ (mixed >>> MULBERRY_SHIFT_C)) >>> 0) / SEED_RANGE
  }
}

function shuffled(length: number, seed: number, cycle: number): number[] {
  const random = mulberry32(seed + Math.imul(cycle, CYCLE_SEED_STEP))
  const order = Array.from({ length }, (_, index) => index)
  // Fisher-Yates.
  for (let index = length - 1; index > 0; index -= 1) {
    const swapWith = Math.floor(random() * (index + 1))
    ;[order[index], order[swapWith]] = [order[swapWith]!, order[index]!]
  }
  return order
}

/**
 * The order of one cycle: a permutation of `0..length-1`, fixed by seed and cycle.
 * When a cycle would open on the line the previous one closed on, its first two
 * lines trade places; that never touches its last line, so the rule holds for
 * every cycle without looking further back.
 */
export function rotationOrder(length: number, seed: number, cycle: number): readonly number[] {
  if (length < MIN_SHUFFLE_LENGTH) return Array.from({ length }, (_, index) => index)
  const order = shuffled(length, seed, cycle)
  if (cycle > 0 && order[0] === shuffled(length, seed, cycle - 1)[length - 1]) {
    ;[order[0], order[1]] = [order[1]!, order[0]!]
  }
  return order
}

/** A fresh session's rotation, at the first line of its first cycle. */
export function startRotation(seed: number): QuoteRotation {
  return { seed, cycle: 0, position: 0 }
}

/** The index into the quote list that this rotation shows. */
export function rotationIndex(rotation: QuoteRotation, length: number): number {
  return rotationOrder(length, rotation.seed, rotation.cycle)[rotation.position] ?? 0
}

/** One step on; past the last line of a cycle, the first line of a reshuffled next cycle. */
export function nextRotation(rotation: QuoteRotation, length: number): QuoteRotation {
  if (rotation.position + 1 < length) return { ...rotation, position: rotation.position + 1 }
  return { seed: rotation.seed, cycle: rotation.cycle + 1, position: 0 }
}

/** A seed for a new session, from `random` in [0, 1). */
export function newSeed(random: () => number): number {
  return Math.floor(random() * SEED_RANGE)
}

function isWholeNumber(value: unknown, below: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value < below
}

/** A stored rotation read back, or null when it is missing, malformed or out of range. */
export function parseRotation(raw: string | null, length: number): QuoteRotation | null {
  if (!raw) return null
  let value: unknown
  try {
    value = JSON.parse(raw)
  } catch {
    return null
  }
  if (typeof value !== 'object' || value === null) return null
  const { seed, cycle, position } = value as Record<string, unknown>
  if (
    !isWholeNumber(seed, SEED_RANGE) ||
    !isWholeNumber(cycle, Number.MAX_SAFE_INTEGER) ||
    !isWholeNumber(position, length)
  ) {
    return null
  }
  return { seed, cycle, position }
}
