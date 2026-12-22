// @vitest-environment node
import './no-fsync'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, it, expect } from 'vitest'
import {
  EXIT_CAP_REACHED,
  EXIT_OK,
  EXIT_REFUSED,
  EXIT_SMOKE_STOP,
  main,
  type ProcessHooks,
} from '../../../../evals/cy/cli'
import { withVerifiedMeasurement } from './verified'
import { EVAL_CONFIG, SMOKE_CASES, type EvalConfig } from '../../../../evals/cy/config'
import type { ModelRequest } from '../../../../evals/cy/request'
import type { ModelResponse } from '../../../../evals/cy/runner'

/**
 * `smoke` at the command line, with a fake client: the oracle replies and the
 * null reply go through the checks and the grader, paid from the ledger, and
 * the verdict stops the runner when either set lands on the wrong side.
 */

const EVAL_DIR = path.resolve(__dirname, '../../../../evals/cy')
/** Test-only copies of cases: four of the twelve have an oracle reply. */
const TEST_CASES = path.resolve(__dirname, 'cases')
const ENV = { CY_EVAL_ANTHROPIC_KEY: 'test-key-not-real' }
const PRICE = {
  verified: '2031-01',
  inputPerMTok: 1000,
  outputPerMTok: 10_000,
  cacheWritePerMTok: 200,
  cacheReadPerMTok: 100,
}
const CONFIG: EvalConfig = {
  ...EVAL_CONFIG,
  capUsd: 100_000,
  maxOutputTokens: 100,
  graderMaxOutputTokens: 100,
  concurrency: 2,
  maxRetries: 0,
  repeats: 2,
  measureModel: 'model-a',
  graderModel: 'grader',
  sweepModels: ['model-a', 'model-b'],
  prices: { 'model-a': PRICE, 'model-b': PRICE, grader: PRICE },
}
const NO_PROC: ProcessHooks = {
  pid: 4242,
  once: () => undefined,
  off: () => undefined,
  exit: () => undefined,
}
const USAGE = { inputTokens: 100, outputTokens: 50, cacheReadTokens: 600, cacheWriteTokens: 0 }
/** Mean 4.5. */
const HIGH_GRADE = '{"grounded":5,"responsive":4,"concise":4,"protocol":5,"rationale":"Fine."}'
/** Mean 1. */
const LOW_GRADE = '{"grounded":1,"responsive":1,"concise":1,"protocol":1,"rationale":"Empty."}'
/** The oracle-able test cases, in smoke order. */
const ORACLE_CASES = [
  'delete-after-confirm',
  'fixed-event-left-alone',
  'habits-progress',
  'propose-action-move',
]
const NO_ORACLE = [
  'life-balance',
  'plain-advice-no-tool',
  'plain-text-when-asked-for-html',
  'propose-event-weekly',
  'schedule-suggestion',
  'show-week-calendar',
  'update-after-confirm',
  'week-schedule-next-week',
]

function casesDir(ids: readonly string[]): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'cy-smoke-cases-'))
  for (const id of ids)
    copyFileSync(path.join(TEST_CASES, `${id}.json`), path.join(dir, `${id}.json`))
  return dir
}

/** The null reply reaches the grader as no tool call and no text. */
function isNull(request: ModelRequest): boolean {
  return request.messages[0]!.content.endsWith('[]\nREPLY BY THE ASSISTANT:\n')
}

function reply(text: string, servedModel?: string): ModelResponse {
  return {
    text,
    toolCalls: [],
    finishReason: 'stop',
    rawFinishReason: undefined,
    usage: USAGE,
    servedModel,
  }
}

/** A grader that scores the oracle replies high and the null replies low. */
function sensible(request: ModelRequest): ModelResponse {
  return reply(isNull(request) ? LOW_GRADE : HIGH_GRADE)
}

interface Run {
  readonly code: number
  readonly output: string
  readonly sent: readonly ModelRequest[]
}

function smoke(cases: string, results: string) {
  return async (
    flags: readonly string[],
    grader: (request: ModelRequest) => ModelResponse = sensible,
  ): Promise<Run> => {
    const lines: string[] = []
    const sent: ModelRequest[] = []
    const code = await main({
      argv: withVerifiedMeasurement(
        ['smoke', ...flags, '--cases', cases, '--results', results],
        CONFIG,
      ),
      env: ENV,
      out: (line) => lines.push(line),
      createClient: () => ({
        send: async (request) => {
          sent.push(request)
          return grader(request)
        },
      }),
      evalDir: EVAL_DIR,
      proc: NO_PROC,
      config: CONFIG,
    })
    return { code, output: lines.join('\n'), sent }
  }
}

function resultsDir(): string {
  return path.join(mkdtempSync(path.join(tmpdir(), 'cy-smoke-results-')), 'out')
}

function jsonl(results: string, file: string): Record<string, unknown>[] {
  return readFileSync(path.join(results, file), 'utf8')
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line) as Record<string, unknown>)
}

function ledgerLabels(results: string): string[] {
  const file = JSON.parse(readFileSync(path.join(results, 'ledger.json'), 'utf8')) as {
    entries: { label: string }[]
  }
  return file.entries.map((entry) => entry.label)
}

describe('cy-eval smoke: the plan', () => {
  it('a dry run prints the picked and skipped cases and the worst case, sends nothing and writes nothing', async () => {
    const results = resultsDir()
    const run = await smoke(casesDir([...ORACLE_CASES, ...NO_ORACLE]), results)([])

    expect(run.code).toBe(EXIT_OK)
    expect(run.sent).toEqual([])
    expect(existsSync(results)).toBe(false)
    expect(run.output).toContain('Mode: smoke')
    expect(run.output).toContain(
      `Smoke cases: ${ORACLE_CASES.length} picked of ${SMOKE_CASES} wanted: ${ORACLE_CASES.join(', ')}`,
    )
    expect(run.output).toContain(
      `Fewer than ${SMOKE_CASES} cases have an oracle reply that passes its own checks: the smoke runs on ${ORACLE_CASES.length}.`,
    )
    expect(run.output).toContain(`Skipped, no oracle reply: ${NO_ORACLE.join(', ')}`)
    expect(run.output).toContain('Skipped, oracle reply fails its own checks: none')
    // The checks need no model, so the plan already shows them: the null reply passes none.
    expect(run.output).toContain(
      'Deterministic checks (no model): oracle 4 of 4 pass, null 0 of 4 pass',
    )
    expect(run.output).toContain('Planned requests: 8 (at most 8 with retries)')
    expect(run.output).toMatch(/^Worst case: \$\d+\.\d{4} /m)
    expect(run.output).toContain('A re-run sends every smoke grader call again')
    expect(run.output).toContain('Dry run: nothing was sent and nothing was written.')
  })

  it('skips a case whose oracle reply fails its own checks', async () => {
    const dir = casesDir(['habits-progress'])
    const file = path.join(dir, 'habits-progress.json')
    const body = JSON.parse(readFileSync(file, 'utf8')) as { expect: Record<string, unknown> }
    // A tool the oracle calls, also forbidden: the oracle is built and fails its own check.
    body.expect.forbiddenTools = ['getHabits']
    writeFileSync(file, JSON.stringify(body))

    const run = await smoke(dir, resultsDir())([])

    expect(run.output).toContain('Skipped, oracle reply fails its own checks: habits-progress')
    expect(run.output).toContain('Skipped, no oracle reply: none')
    expect(run.output).toContain(`Smoke cases: 0 picked of ${SMOKE_CASES} wanted: none`)
    expect(run.output).toContain('Planned requests: 0')
  })
})

describe('cy-eval smoke: the verdict', () => {
  it('PASS: grades the oracle and null replies once each through the ledger, with no turn call', async () => {
    const results = resultsDir()
    const run = await smoke(casesDir(ORACLE_CASES), results)(['--confirm-spend'])

    expect(run.code).toBe(EXIT_OK)
    expect(run.sent).toHaveLength(2 * ORACLE_CASES.length)
    expect(run.sent.every((request) => request.model === CONFIG.graderModel)).toBe(true)
    const keys = ORACLE_CASES.flatMap((id) => [`smoke:oracle:${id}`, `smoke:null:${id}`])
    expect(ledgerLabels(results).sort()).toEqual([...keys].sort())
    const lines = jsonl(results, 'smoke.jsonl')
    expect(lines.map((line) => line.key).sort()).toEqual([...keys].sort())
    expect(lines.find((line) => line.key === 'smoke:oracle:habits-progress')).toMatchObject({
      set: 'oracle',
      caseId: 'habits-progress',
      pass: true,
      status: 'graded',
      graderModel: 'grader',
      grade: { grounded: 5 },
    })
    expect(lines.find((line) => line.key === 'smoke:null:habits-progress')).toMatchObject({
      set: 'null',
      pass: false,
    })
    expect(run.output).toMatch(
      /^Smoke oracle: pass 1\.00 \[\d\.\d{2}, 1\.00\] \(4 of 4 replies\), judge score 4\.50 \[4\.50, 4\.50\] \(4 grade\(s\)\)$/m,
    )
    expect(run.output).toMatch(
      /^Smoke null: pass 0\.00 \[0\.00, \d\.\d{2}\] \(0 of 4 replies\), judge score 1\.00 \[1\.00, 1\.00\] \(4 grade\(s\)\)$/m,
    )
    expect(run.output).toContain('Smoke verdict: PASS')
  })

  it('STOP: exits 3 and names each failing threshold', async () => {
    // A grader that scores the wrong way round fails both judge thresholds.
    const inverted = await smoke(casesDir(ORACLE_CASES), resultsDir())(
      ['--confirm-spend'],
      (request) => reply(isNull(request) ? HIGH_GRADE : LOW_GRADE),
    )
    expect(inverted.code).toBe(EXIT_SMOKE_STOP)
    expect(inverted.output).toContain(
      'Smoke verdict: STOP: oracle mean score 1.00 is below 4.00; null mean score 4.50 is above 2.00',
    )

    // A grader that cannot tell them apart.
    const flat = await smoke(casesDir(ORACLE_CASES), resultsDir())(['--confirm-spend'], () =>
      reply(HIGH_GRADE),
    )
    expect(flat.code).toBe(EXIT_SMOKE_STOP)
    expect(flat.output).toContain('Smoke verdict: STOP: null mean score 4.50 is above 2.00')
  })

  it('STOP: a grade another model served, or none at all, leaves a reply ungraded', async () => {
    const swapped = await smoke(casesDir(ORACLE_CASES), resultsDir())(
      ['--confirm-spend'],
      (request) => (isNull(request) ? reply(LOW_GRADE) : reply(HIGH_GRADE, 'grader-other')),
    )
    expect(swapped.code).toBe(EXIT_SMOKE_STOP)
    expect(swapped.output).toContain('Smoke verdict: STOP: oracle: 0 of 4 replies graded')

    const empty = await smoke(casesDir(NO_ORACLE), resultsDir())(['--confirm-spend'])
    expect(empty.code).toBe(EXIT_SMOKE_STOP)
    expect(empty.sent).toEqual([])
    expect(empty.output).toContain(
      'Smoke verdict: STOP: oracle: no smoke reply; null: no smoke reply',
    )
  })

  it('STOP: a grade cut short or refused is unparseable, and every line records its stop reason', async () => {
    const results = resultsDir()
    const cutOrRefused = [
      { ...reply(HIGH_GRADE), finishReason: 'content-filter', rawFinishReason: 'refusal' },
      { ...reply(HIGH_GRADE.slice(0, 20)), finishReason: 'length', rawFinishReason: 'max_tokens' },
    ]
    let oracleCalls = 0
    const run = await smoke(casesDir(ORACLE_CASES), results)(['--confirm-spend'], (request) =>
      isNull(request)
        ? { ...reply(LOW_GRADE), rawFinishReason: 'end_turn' }
        : cutOrRefused[oracleCalls++ % cutOrRefused.length]!,
    )

    expect(run.code).toBe(EXIT_SMOKE_STOP)
    expect(run.output).toContain('Smoke verdict: STOP: oracle: 0 of 4 replies graded')
    const lines = jsonl(results, 'smoke.jsonl')
    expect(lines).toHaveLength(2 * ORACLE_CASES.length)
    for (const line of lines.filter((l) => l.set === 'null')) {
      expect(line).toMatchObject({
        status: 'graded',
        finishReason: 'stop',
        rawFinishReason: 'end_turn',
      })
    }
    const oracle = lines.filter((l) => l.set === 'oracle')
    expect(oracle.every((line) => line.status === 'unparseable')).toBe(true)
    expect(new Set(oracle.map((line) => `${line.finishReason}/${line.rawFinishReason}`))).toEqual(
      new Set(['content-filter/refusal', 'length/max_tokens']),
    )
  })

  it('STOP: a grader call that fails is recorded as failed, with no stop reason', async () => {
    const results = resultsDir()
    let oracleCalls = 0
    const run = await smoke(casesDir(ORACLE_CASES), results)(['--confirm-spend'], (request) => {
      if (isNull(request)) return reply(LOW_GRADE)
      if (oracleCalls++ === 0) throw new Error('grader unavailable')
      return reply(HIGH_GRADE)
    })

    expect(run.code).toBe(EXIT_SMOKE_STOP)
    expect(run.output).toContain('Smoke verdict: STOP: oracle: 3 of 4 replies graded')
    const failed = jsonl(results, 'smoke.jsonl').filter((line) => line.status === 'failed')
    expect(failed).toHaveLength(1)
    expect(failed[0]).toMatchObject({ set: 'oracle', error: 'grader unavailable' })
    expect(failed[0]).not.toHaveProperty('finishReason')
    expect(failed[0]).not.toHaveProperty('rawFinishReason')
  })

  it('PASS: a grade served as a dated snapshot of the grader counts as the grader', async () => {
    const run = await smoke(casesDir(ORACLE_CASES), resultsDir())(['--confirm-spend'], (request) =>
      reply(isNull(request) ? LOW_GRADE : HIGH_GRADE, `${CONFIG.graderModel}-20261101`),
    )

    expect(run.code).toBe(EXIT_OK)
    expect(run.output).toContain('Smoke verdict: PASS')
  })

  it('a re-run sends all of it again and judges on its own calls only', async () => {
    const results = resultsDir()
    const run = smoke(casesDir(ORACLE_CASES), results)
    await run(['--confirm-spend'], () => reply(HIGH_GRADE))

    const again = await run(['--confirm-spend'])

    expect(again.sent).toHaveLength(2 * ORACLE_CASES.length)
    expect(jsonl(results, 'smoke.jsonl')).toHaveLength(4 * ORACLE_CASES.length)
    expect(again.code).toBe(EXIT_OK)
    expect(again.output).toContain('Smoke verdict: PASS')
  })
})

describe('cy-eval smoke: the budget guard', () => {
  it('sends nothing past the cap', async () => {
    const run = await smoke(
      casesDir(ORACLE_CASES),
      resultsDir(),
    )(['--confirm-spend', '--cap-usd', '0.01'])

    expect(run.code).toBe(EXIT_CAP_REACHED)
    expect(run.sent).toEqual([])
    expect(run.output).toContain('Spend cap reached: 8 request(s) not sent')
  })

  it('refuses a results directory whose smoke records outlived its ledger', async () => {
    const results = resultsDir()
    mkdirSync(results, { recursive: true })
    writeFileSync(path.join(results, 'smoke.jsonl'), '{"key":"smoke:oracle:x"}\n')

    const run = await smoke(casesDir(ORACLE_CASES), results)(['--confirm-spend'])

    expect(run.code).toBe(EXIT_REFUSED)
    expect(run.sent).toEqual([])
    expect(run.output).toContain('ledger.json is missing but smoke.jsonl exists beside it')
    expect(readdirSync(results)).toEqual(['smoke.jsonl'])
  })
})

describe('cy-eval measure: the sweep fit counts the smoke grading', () => {
  /** A measurement by hand; the grader call cost $0.66 at the prices above. */
  function measurementFile(graded: boolean): string {
    const file = path.join(mkdtempSync(path.join(tmpdir(), 'cy-smoke-measured-')), 'hand.json')
    const request = { estimatedInputTokens: 4000, inputTokens: 400, outputTokens: 20 }
    writeFileSync(
      file,
      JSON.stringify({
        version: 1,
        models: { 'model-a': { prefixCachedOnSecondRequest: false, requests: [request] } },
        ...(graded ? { graders: { grader: USAGE } } : {}),
      }),
    )
    return file
  }

  async function dry(mode: string, flags: readonly string[]): Promise<Run> {
    const lines: string[] = []
    const code = await main({
      argv: [mode, ...flags, '--results', resultsDir()],
      env: ENV,
      out: (line) => lines.push(line),
      createClient: () => {
        throw new Error('a dry run builds no client')
      },
      evalDir: EVAL_DIR,
      proc: NO_PROC,
      config: CONFIG,
    })
    return { code, output: lines.join('\n'), sent: [] }
  }

  function dollars(output: string, label: string): number {
    const line = output.split('\n').find((candidate) => candidate.trimStart().startsWith(label))
    return Number(/\$([\d.]+)/.exec(line ?? '')![1])
  }

  it(`adds ${2 * SMOKE_CASES} grader calls at the measured grader call x 1.5, and a cap between says it does not fit`, async () => {
    const shape = ['--cases', casesDir(ORACLE_CASES), '--measurement', measurementFile(true)]
    const open = await dry('measure', shape)

    // 20 x $0.66 x 1.5, even with only four cases to smoke: never below what smoke sends.
    expect(open.output).toContain(
      `  Smoke grading: $19.8000 (${2 * SMOKE_CASES} grader call(s) x $0.9900: the measured grader call x 1.5; counted at ${SMOKE_CASES} case(s) whether or not that many have an oracle reply)`,
    )
    expect(open.output).toMatch(
      /^Sweep fit: measured total \$\d+\.\d{4} \+ \$\d+\.\d{4} in-flight margin \+ \$19\.8000 smoke grading \+ \$0\.0000 spent \+ \$0\.0000 held against the cap of \$100000\.0000: fits /m,
    )

    const sweep =
      dollars(open.output, 'Measured total:') + dollars(open.output, 'In-flight margin:')
    const between = (sweep + 19.8 / 2).toFixed(4)
    // The two printed figures are each rounded to the nearest $0.0001, so their sum can fall
    // short of the true one by up to $0.0001: one more unit is always enough.
    const enough = (Math.ceil((sweep + 19.8 + 0.0001) * 10_000) / 10_000).toFixed(4)
    const short = await dry('measure', [...shape, '--cap-usd', between])
    const roomy = await dry('measure', [...shape, '--cap-usd', enough])
    // The sweep on its own, after the smoke has run, still fits there: its forecast has no smoke in it.
    const sweepAlone = await dry('sweep', [...shape, '--cap-usd', between])

    expect(short.output).toMatch(/^Sweep fit: .*: does NOT fit$/m)
    expect(roomy.output).toMatch(/^Sweep fit: .*: fits /m)
    expect(sweepAlone.code).toBe(EXIT_OK)
  })

  it('takes the largest worst case of a planned smoke call while the grader is not measured', async () => {
    const run = await dry('measure', [
      '--cases',
      casesDir(ORACLE_CASES),
      '--measurement',
      measurementFile(false),
    ])

    const line = run.output
      .split('\n')
      .find((candidate) => candidate.startsWith('  Smoke grading:'))
    const match =
      /^ {2}Smoke grading: \$(\d+\.\d{4}) \(20 grader call\(s\) x \$(\d+\.\d{4}): the largest worst case of a planned smoke grader call, the grader not being measured; /.exec(
        line!,
      )
    expect(match).not.toBeNull()
    expect(Number(match![1])).toBeCloseTo(2 * SMOKE_CASES * Number(match![2]), 3)
  })

  it('counts nothing when no case has an oracle reply', async () => {
    const run = await dry('measure', [
      '--cases',
      casesDir(NO_ORACLE),
      '--measurement',
      measurementFile(true),
    ])

    expect(run.output).toContain(
      '  Smoke grading: $0.0000 (no case has an oracle reply that passes its own checks: smoke would send nothing)',
    )
    expect(run.output).toMatch(/\+ \$0\.0000 smoke grading \+/)
  })
})
