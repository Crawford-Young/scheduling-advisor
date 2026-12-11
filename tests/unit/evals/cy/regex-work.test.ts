// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { WorkBudgetExceeded, workDuring } from './regex-work'

/** Input lengths compared: the second is this many times the first. */
const GROWTH = 4
const SHORT = 256
const BUDGET = 5_000_000

/** The steps one search of `pattern` takes over `input`, as the model counts them. */
function searchSteps(pattern: RegExp, input: string): number {
  return workDuring(() => pattern.exec(input), BUDGET).steps
}

/** How many times the steps grow when the input grows `GROWTH` times. */
function stepGrowth(pattern: RegExp, line: (length: number) => string): number {
  return searchSteps(pattern, line(SHORT * GROWTH)) / searchSteps(pattern, line(SHORT))
}

const letters = (length: number): string => 'a'.repeat(length)
const spaces = (length: number): string => ' '.repeat(length)
const digits = (length: number): string => '1'.repeat(length)
const WORD = 'ab '
const words = (length: number): string => WORD.repeat(length / WORD.length)

describe('workDuring', () => {
  it('finds the match V8 finds, for every shape the scrub uses', () => {
    const cases: readonly [RegExp, string][] = [
      [/(?<![a-z])[a-z]+c/u, 'xx abbc'],
      [/b+?c/u, 'abbbc'],
      [/(?:ab|a)(?:bc|c)$/, 'zabc'],
      [/\d{4}-\d{2}-\d{2}(?!\d)/u, '2026-03-04 2026-03-045'],
      [/x(?:y(?:z)?)?|[^\s]{1,3}?q/u, 'xy aaq'],
      [/^\[DENY\](?: reason: (.*))?$/, '[DENY] reason: no'],
      [/\p{L}{2,}/u, 'é ab'],
      [/(?<=😀)a/u, '\u{1F600}a'],
      [/(?<![\p{L}])\u{1F600}+/u, 'b\u{1F600} \u{1F600}\u{1F600}'],
      [/(?:a*)*b/u, 'aaac'],
      // Named groups as strings: the tsconfig target predates their literal syntax.
      [new RegExp('(a)|(?<n>b)', 'u'), 'cb'],
      [/\u0000/g, 'a\u0000b'],
      [/{/, 'a{'],
      [/\x41\cJ/u, 'A\n'],
      [/./u, ''],
    ]
    for (const [pattern, input] of cases) {
      let found: RegExpExecArray | null = null
      workDuring(() => {
        found = pattern.exec(input)
      }, BUDGET)
      pattern.lastIndex = 0
      expect(found).toEqual(pattern.exec(input))
    }
  })

  it('models the expressions String.prototype.replace and match run, global ones included', () => {
    let replaced = ''
    let matched: RegExpMatchArray | null = null
    const work = workDuring(() => {
      replaced = 'a\u0000b\u0000'.replace(/\u0000/g, '-')
      matched = 'x1y22'.match(/\d+/g)
    }, BUDGET)
    expect(replaced).toBe('a-b-')
    expect(matched).toEqual(['1', '22'])
    expect(work.expressions).toBe(2)
    expect(work.steps).toBeGreaterThan(0)
  })

  it('counts steps that grow with the input for a pattern tried once per run', () => {
    expect(stepGrowth(/(?<![a-z])[a-z]+!/u, letters)).toBeLessThanOrEqual(GROWTH)
  })

  it('counts steps that grow with the square of the input when a run is rescanned from every position', () => {
    expect(stepGrowth(/[a-z]+!/u, letters)).toBeGreaterThan(GROWTH * 2)
    expect(stepGrowth(/(?:\s*\S)*!/u, words)).toBeGreaterThan(GROWTH * 2)
  })

  it('counts steps that grow with the square of the input when two runs overlap in one attempt', () => {
    expect(stepGrowth(/(?<!\s)\s*\s*!/u, spaces)).toBeGreaterThan(GROWTH * 2)
  })

  it('stops a pattern that backtracks exponentially at the budget', () => {
    expect(() => workDuring(() => /(?:a+)+!/u.exec(letters(SHORT)), BUDGET)).toThrow(
      WorkBudgetExceeded,
    )
    expect(() => workDuring(() => /(?:\w|\d)+!/u.exec(digits(SHORT)), BUDGET)).toThrow(
      WorkBudgetExceeded,
    )
  })

  it('puts the native exec back once the action ends, even when it throws', () => {
    const native = RegExp.prototype.exec
    expect(() =>
      workDuring(() => {
        throw new Error('boom')
      }, BUDGET),
    ).toThrow('boom')
    expect(RegExp.prototype.exec).toBe(native)
  })

  it('refuses syntax and flags it does not model, rather than miscounting them', () => {
    for (const pattern of [
      /(a)\1/,
      /\bx/,
      /x/i,
      /x/m,
      /x/y,
      new RegExp(String.raw`(?<n>a)\k<n>`, 'u'),
    ]) {
      expect(() => workDuring(() => pattern.exec('x'), BUDGET)).toThrow(/not modelled/)
    }
  })
})
