/**
 * The 95% intervals the `grade` summary prints, and the decision rule read off
 * them. Pure functions: no I/O, no randomness.
 *
 * Every interval uses the normal quantile z = 1.96, the mean and the Welch
 * difference included: no t quantile. With a few dozen turns per arm the two
 * differ in the second decimal at most; with fewer, a z interval is a little
 * narrower than a t one would be.
 */

/** The two-sided 95% normal quantile. */
export const Z_95 = 1.96

const Z_SQUARED = Z_95 * Z_95
/** The fewest values a sample standard deviation can be taken from. */
const MIN_SAMPLE = 2

/** A point estimate and its 95% interval. */
export interface Interval {
  readonly estimate: number
  readonly low: number
  readonly high: number
}

/** `passed` of `total` trials. */
export interface PassCount {
  readonly passed: number
  readonly total: number
}

/** What the decision rule says of a candidate against its baseline. */
export type Verdict = 'worse' | 'better' | 'within-noise' | 'not-enough-data'

/** Wilson score interval for a pass rate; null for no trials. */
export function wilsonInterval({ passed, total }: PassCount): Interval | null {
  if (!Number.isInteger(passed) || !Number.isInteger(total) || passed < 0 || passed > total) {
    throw new RangeError(`not a pass count: ${passed} of ${total}`)
  }
  if (total === 0) return null
  const rate = passed / total
  const denominator = 1 + Z_SQUARED / total
  const centre = (rate + Z_SQUARED / (2 * total)) / denominator
  const half =
    (Z_95 / denominator) * Math.sqrt((rate * (1 - rate)) / total + Z_SQUARED / (4 * total * total))
  return {
    estimate: rate,
    low: Math.max(0, centre - half),
    high: Math.min(1, centre + half),
  }
}

function mean(values: readonly number[]): number {
  return values.reduce((sum, value) => sum + value, 0) / values.length
}

/** The sample variance (n - 1 in the denominator). */
function variance(values: readonly number[]): number {
  const centre = mean(values)
  return values.reduce((sum, value) => sum + (value - centre) ** 2, 0) / (values.length - 1)
}

/** Normal-approximation interval for a mean; null for fewer than two values. */
export function meanInterval(values: readonly number[]): Interval | null {
  if (values.length < MIN_SAMPLE) return null
  const estimate = mean(values)
  const half = Z_95 * Math.sqrt(variance(values) / values.length)
  return { estimate, low: estimate - half, high: estimate + half }
}

/**
 * Newcombe's hybrid score interval (method 10) for the difference of two pass
 * rates, `a` minus `b`, built from each arm's Wilson interval; null when either
 * arm has no trials.
 */
export function newcombeDifference(a: PassCount, b: PassCount): Interval | null {
  const first = wilsonInterval(a)
  const second = wilsonInterval(b)
  if (first === null || second === null) return null
  const estimate = first.estimate - second.estimate
  return {
    estimate,
    low: estimate - Math.hypot(first.estimate - first.low, second.high - second.estimate),
    high: estimate + Math.hypot(first.high - first.estimate, second.estimate - second.low),
  }
}

/**
 * Welch interval for the difference of two means, `a` minus `b`: unequal
 * variances, z = 1.96; null when either arm has fewer than two values.
 */
export function welchDifference(a: readonly number[], b: readonly number[]): Interval | null {
  if (a.length < MIN_SAMPLE || b.length < MIN_SAMPLE) return null
  const estimate = mean(a) - mean(b)
  const half = Z_95 * Math.sqrt(variance(a) / a.length + variance(b) / b.length)
  return { estimate, low: estimate - half, high: estimate + half }
}

function whollyBelowZero(interval: Interval | null): boolean {
  return interval !== null && interval.high < 0
}

function whollyAboveZero(interval: Interval | null): boolean {
  return interval !== null && interval.low > 0
}

/**
 * The decision rule, on candidate-minus-baseline intervals for the
 * deterministic pass rate and the judge score: worse when either lies wholly
 * below 0; not enough data when either interval is missing; better when either
 * lies wholly above 0 (and none below); within noise only when the intervals
 * span 0. Better and within noise decide the same way: the candidate is not
 * worse, so cost and refusals decide whether it replaces its baseline.
 */
export function verdict(pass: Interval | null, score: Interval | null): Verdict {
  if (whollyBelowZero(pass) || whollyBelowZero(score)) return 'worse'
  if (pass === null || score === null) return 'not-enough-data'
  if (whollyAboveZero(pass) || whollyAboveZero(score)) return 'better'
  return 'within-noise'
}
