// @vitest-environment node
import { mkdirSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, it, expect } from 'vitest'
import { checkLine, checkSummaryLines } from '../../../../evals/cy/check-summary'
import { EXIT_OK, main } from '../../../../evals/cy/cli'
import { EVAL_CONFIG, type EvalConfig } from '../../../../evals/cy/config'
import type { DeterministicResult } from '../../../../evals/cy/grading'

const EVAL_DIR = path.resolve(__dirname, '../../../../evals/cy')
const MICRO = 1_000_000

function checked(names: Record<string, boolean>): DeterministicResult {
  const checks = Object.entries(names).map(([name, pass]) => ({ name: name.split('#')[0]!, pass }))
  return {
    pass: checks.every((result) => result.pass),
    outcome: 'answered',
    refused: false,
    checks,
  }
}

const TURN = { key: 'turn:model-a:a-case:1', model: 'model-a', caseId: 'a-case', repeat: 1 }

describe('checkLine', () => {
  it('carries the labels of the case beside the result, and none the case does not have', () => {
    const result = checked({ 'tool-choice': true })
    expect(checkLine(TURN, { tier: 'opus', conversationType: 'check_in' }, result)).toEqual({
      key: TURN.key,
      turnModel: 'model-a',
      caseId: 'a-case',
      repeat: 1,
      tier: 'opus',
      conversationType: 'check_in',
      ...result,
    })
    const bare = checkLine(TURN, {}, result)
    expect(bare).not.toHaveProperty('tier')
    expect(bare).not.toHaveProperty('conversationType')
  })
})

describe('checkSummaryLines', () => {
  it('prints nothing for no turn', () => {
    expect(checkSummaryLines([])).toEqual([])
  })

  it('counts each kind of check over the turns it ran in, in first-seen order', () => {
    const lines = checkSummaryLines([
      checkLine(
        TURN,
        {},
        checked({ 'tool-choice': true, 'arg-equals#1': true, 'arg-equals#2': false }),
      ),
      checkLine(TURN, {}, checked({ 'tool-choice': false, 'call-count': true })),
    ])
    expect(lines).toEqual([
      'Checks by kind (passed of run): tool-choice 1 of 2, arg-equals 1 of 2, call-count 1 of 1',
    ])
  })

  it('breaks the passing turns down by tier and conversation type, per model', () => {
    const pass = checked({ 'tool-choice': true })
    const fail = checked({ 'tool-choice': false })
    const other = { ...TURN, model: 'model-b' }
    const lines = checkSummaryLines([
      checkLine(TURN, { tier: 'opus', conversationType: 'check_in' }, pass),
      checkLine(other, { tier: 'opus', conversationType: 'check_in' }, fail),
      checkLine(TURN, { tier: 'sonnet' }, pass),
      checkLine(TURN, { tier: 'sonnet' }, fail),
      checkLine(other, {}, pass),
    ])
    expect(lines.slice(1)).toEqual([
      'By tier (turns passing every check): opus: model-a 1 of 1, model-b 0 of 1; sonnet: model-a 1 of 2; unlabelled: model-b 1 of 1',
      'By conversation type (turns passing every check): check_in: model-a 1 of 1, model-b 0 of 1; unlabelled: model-a 1 of 2, model-b 1 of 1',
    ])
  })

  it('leaves out the breakdown of a label no case carries', () => {
    const lines = checkSummaryLines([checkLine(TURN, { tier: 'opus' }, checked({ a: true }))])
    expect(lines).toEqual([
      'Checks by kind (passed of run): a 1 of 1',
      'By tier (turns passing every check): opus: model-a 1 of 1',
    ])
  })
})

describe('cy-eval grade: the check summary', () => {
  const CONFIG: EvalConfig = {
    ...EVAL_CONFIG,
    maxRetries: 0,
    graderModel: 'grader',
    prices: { grader: EVAL_CONFIG.prices[EVAL_CONFIG.graderModel]! },
  }
  const LABELLED = {
    id: 'labelled',
    tier: 'opus',
    conversationType: 'check_in',
    userTurn: 'Add yoga on Monday at 07:00 for 45 minutes.',
    context: { now: '2031-03-12T15:30:00.000Z', timeZone: 'UTC', credits: 10 },
    expect: {
      tools: ['proposeEvent'],
      args: { proposeEvent: { calls: 1, assert: [{ path: 'date', equals: '2031-03-17' }] } },
    },
  }

  it('prints the per-kind counts and the label breakdowns on a dry grade, and writes nothing', async () => {
    const cases = mkdtempSync(path.join(tmpdir(), 'cy-summary-cases-'))
    writeFileSync(path.join(cases, 'labelled.json'), JSON.stringify(LABELLED))
    const results = path.join(mkdtempSync(path.join(tmpdir(), 'cy-summary-results-')), 'out')
    mkdirSync(results, { recursive: true })
    const turn = (model: string, date: string): string =>
      JSON.stringify({
        key: `turn:${model}:labelled:1`,
        model,
        caseId: 'labelled',
        repeat: 1,
        finishReason: 'tool-calls',
        toolCalls: [
          { name: 'proposeEvent', args: { title: 'Yoga', date, start: '07:00', end: '07:45' } },
        ],
      })
    writeFileSync(
      path.join(results, 'turns.jsonl'),
      `${turn('model-a', '2031-03-17')}\n${turn('model-b', '2031-03-18')}\n`,
    )
    writeFileSync(
      path.join(results, 'ledger.json'),
      JSON.stringify({
        version: 2,
        capMicroUsd: 100 * MICRO,
        spentMicroUsd: 0,
        open: [],
        entries: [],
      }),
    )
    const before = readdirSync(results).sort()
    const lines: string[] = []

    const code = await main({
      argv: [
        'grade',
        '--cases',
        cases,
        '--results',
        results,
        '--models',
        'model-a,model-b',
        '--repeats',
        '1',
      ],
      env: {},
      out: (line) => lines.push(line),
      createClient: () => {
        throw new Error('a dry grade builds no client')
      },
      config: CONFIG,
      evalDir: EVAL_DIR,
      proc: { pid: 1, once: () => undefined, off: () => undefined, exit: () => undefined },
    })

    expect(lines.join('\n')).toContain('Deterministic checks: 1 of 2 turns pass')
    expect(code).toBe(EXIT_OK)
    expect(lines).toContain(
      'Checks by kind (passed of run): no-refusal 2 of 2, not-truncated 2 of 2, tool-choice 2 of 2, sent-tools-only 2 of 2, args-valid 2 of 2, forbidden-tools 2 of 2, fixed-events 2 of 2, event-refs 2 of 2, non-empty 2 of 2, reply-text 2 of 2, no-markup 2 of 2, call-count 2 of 2, arg-equals 1 of 2',
    )
    expect(lines).toContain(
      'By tier (turns passing every check): opus: model-a 1 of 1, model-b 0 of 1',
    )
    expect(lines).toContain(
      'By conversation type (turns passing every check): check_in: model-a 1 of 1, model-b 0 of 1',
    )
    expect(readdirSync(results).sort()).toEqual(before)
  })
})
