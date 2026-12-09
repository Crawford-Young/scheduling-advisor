// @vitest-environment node
import { describe, it, expect } from 'vitest'
import {
  Z_95,
  meanInterval,
  newcombeDifference,
  verdict,
  welchDifference,
  wilsonInterval,
  type Interval,
} from '../../../../evals/cy/stats'

/** Published values are given to 4 decimals; 3 leaves room for z = 1.96 against 1.959964. */
const DIGITS = 3

function expectInterval(
  actual: Interval | null,
  estimate: number,
  low: number,
  high: number,
): void {
  expect(actual).not.toBeNull()
  expect(actual!.estimate).toBeCloseTo(estimate, DIGITS)
  expect(actual!.low).toBeCloseTo(low, DIGITS)
  expect(actual!.high).toBeCloseTo(high, DIGITS)
}

describe('stats: the 95% intervals the grade summary prints', () => {
  it('uses z = 1.96 throughout', () => {
    expect(Z_95).toBe(1.96)
  })

  describe('wilsonInterval', () => {
    it('matches the published Wilson score interval', () => {
      expectInterval(wilsonInterval({ passed: 8, total: 10 }), 0.8, 0.4902, 0.9433)
      expectInterval(wilsonInterval({ passed: 81, total: 263 }), 0.308, 0.2553, 0.3662)
    })

    it('stays inside 0 and 1 at the edges', () => {
      expectInterval(wilsonInterval({ passed: 0, total: 10 }), 0, 0, 0.2775)
      expectInterval(wilsonInterval({ passed: 10, total: 10 }), 1, 0.7225, 1)
      const none = wilsonInterval({ passed: 0, total: 3 })!
      expect(none.low).toBeGreaterThanOrEqual(0)
      const all = wilsonInterval({ passed: 3, total: 3 })!
      expect(all.high).toBeLessThanOrEqual(1)
    })

    it('has no interval for no trials', () => {
      expect(wilsonInterval({ passed: 0, total: 0 })).toBeNull()
    })

    it('refuses a count that is not one', () => {
      expect(() => wilsonInterval({ passed: 4, total: 3 })).toThrow(RangeError)
      expect(() => wilsonInterval({ passed: -1, total: 3 })).toThrow(RangeError)
      expect(() => wilsonInterval({ passed: 1.5, total: 3 })).toThrow(RangeError)
      expect(() => wilsonInterval({ passed: 1, total: 2.5 })).toThrow(RangeError)
    })
  })

  describe('meanInterval', () => {
    it('is the mean plus and minus 1.96 standard errors, from the sample standard deviation', () => {
      // sd = sqrt(2.5), se = sqrt(2.5 / 5) = 0.7071, half width 1.3859.
      expectInterval(meanInterval([1, 2, 3, 4, 5]), 3, 1.6141, 4.3859)
    })

    it('is a point when every value is the same', () => {
      expectInterval(meanInterval([4, 4, 4]), 4, 4, 4)
    })

    it('has no interval for fewer than two values', () => {
      expect(meanInterval([])).toBeNull()
      expect(meanInterval([4])).toBeNull()
    })
  })

  describe('newcombeDifference (hybrid score, method 10)', () => {
    it('matches the published examples (Newcombe 1998, Table II)', () => {
      const of = (passed: number, total: number) => ({ passed, total })
      expectInterval(newcombeDifference(of(56, 70), of(48, 80)), 0.2, 0.0524, 0.3339)
      expectInterval(newcombeDifference(of(9, 10), of(3, 10)), 0.6, 0.1705, 0.809)
      expectInterval(newcombeDifference(of(6, 7), of(2, 7)), 0.5714, 0.0582, 0.8062)
      expectInterval(newcombeDifference(of(5, 56), of(0, 29)), 0.0893, -0.0381, 0.1926)
      expectInterval(newcombeDifference(of(0, 10), of(0, 20)), 0, -0.1611, 0.2775)
    })

    it('is the first minus the second', () => {
      expectInterval(
        newcombeDifference({ passed: 48, total: 80 }, { passed: 56, total: 70 }),
        -0.2,
        -0.3339,
        -0.0524,
      )
    })

    it('has no interval when either arm has no trials', () => {
      expect(newcombeDifference({ passed: 0, total: 0 }, { passed: 1, total: 2 })).toBeNull()
      expect(newcombeDifference({ passed: 1, total: 2 }, { passed: 0, total: 0 })).toBeNull()
    })
  })

  describe('welchDifference', () => {
    it('is the difference of means plus and minus 1.96 Welch standard errors', () => {
      // se = sqrt(2.5 / 5 + 0 / 4) = 0.7071.
      expectInterval(welchDifference([1, 2, 3, 4, 5], [2, 2, 2, 2]), 1, -0.3859, 2.3859)
      // se = sqrt((1/3) / 4 + 0.3 / 6) = 0.36515.
      expectInterval(welchDifference([4, 5, 4, 5], [3, 4, 3, 4, 3, 4]), 1, 0.2843, 1.7157)
    })

    it('is the first minus the second', () => {
      expectInterval(welchDifference([3, 4, 3, 4, 3, 4], [4, 5, 4, 5]), -1, -1.7157, -0.2843)
    })

    it('has no interval when either arm has fewer than two values', () => {
      expect(welchDifference([4], [3, 4])).toBeNull()
      expect(welchDifference([3, 4], [])).toBeNull()
    })
  })

  describe('verdict: candidate minus baseline', () => {
    const below: Interval = { estimate: -0.2, low: -0.3, high: -0.1 }
    const straddles: Interval = { estimate: 0.02, low: -0.05, high: 0.09 }
    const above: Interval = { estimate: 0.2, low: 0.1, high: 0.3 }
    const touches: Interval = { estimate: -0.1, low: -0.2, high: 0 }

    it('is worse when either interval lies wholly below 0', () => {
      expect(verdict(below, straddles)).toBe('worse')
      expect(verdict(straddles, below)).toBe('worse')
      expect(verdict(above, below)).toBe('worse')
      expect(verdict(below, null)).toBe('worse')
      expect(verdict(null, below)).toBe('worse')
    })

    it('is within noise only when no interval lies wholly on either side of 0', () => {
      expect(verdict(straddles, straddles)).toBe('within-noise')
      expect(verdict(touches, touches)).toBe('within-noise')
      expect(verdict({ estimate: 0.1, low: 0, high: 0.2 }, straddles)).toBe('within-noise')
    })

    it('is better when an interval lies wholly above 0 and none lies below', () => {
      expect(verdict(above, straddles)).toBe('better')
      expect(verdict(straddles, above)).toBe('better')
      expect(verdict(above, above)).toBe('better')
    })

    it('has no verdict when an interval is missing and the other does not show worse', () => {
      expect(verdict(null, straddles)).toBe('not-enough-data')
      expect(verdict(straddles, null)).toBe('not-enough-data')
      expect(verdict(null, null)).toBe('not-enough-data')
    })
  })
})
