// @vitest-environment node
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, it, expect } from 'vitest'
import { evalCaseSchema, type EvalCase } from '../../../../evals/cy/case-schema'
import { computeUntilFromCount } from '@/lib/chat/proposal-until'

const DOC = path.resolve(__dirname, '../../../../docs/agents/cy-eval.md')
const JSON_BLOCK = /```json\n([\s\S]*?)```/g
/** The worked example's walk: weekdays for three weeks from Tuesday 3 June. */
const WALK_ID = 'example-weekday-walk'
/** The last day of its third week: the app ends a weekly pattern `count` weeks after its first day. */
const WALK_LAST_DAY = '2031-06-23'

/** Every JSON block of the doc that is a case (it has a user turn). */
function docCases(): unknown[] {
  const text = readFileSync(DOC, 'utf8')
  return [...text.matchAll(JSON_BLOCK)]
    .map((match) => JSON.parse(match[1]!) as Record<string, unknown>)
    .filter((block) => 'userTurn' in block)
}

describe('the worked case examples in docs/agents/cy-eval.md', () => {
  it('parse under the real case schema', () => {
    const cases = docCases()
    expect(cases.length).toBeGreaterThan(0)
    for (const raw of cases) {
      const parsed = evalCaseSchema.safeParse(raw)
      expect(parsed.error).toBeUndefined()
    }
  })

  it('accept only the recurrence count that ends the walk after three weeks, as the app reads it', () => {
    const walk = docCases()
      .map((raw) => evalCaseSchema.parse(raw))
      .find((evalCase) => evalCase.id === WALK_ID) as EvalCase
    const assertions = walk.expect.args.proposeEvent!.assert
    const date = assertions.find((assertion) => assertion.path === 'date')
    const count = assertions.find((assertion) => assertion.path === 'recurrenceCount')
    expect(date && 'localDate' in date).toBe(true)
    const anchor = (date as { localDate: string }).localDate
    const accepted =
      count && 'equals' in count ? [count.equals] : count && 'oneOf' in count ? count.oneOf : []
    expect(accepted.length).toBeGreaterThan(0)
    for (const value of accepted) {
      expect(computeUntilFromCount(anchor, 'weekly', Number(value)), String(value)).toBe(
        WALK_LAST_DAY,
      )
    }
  })
})
