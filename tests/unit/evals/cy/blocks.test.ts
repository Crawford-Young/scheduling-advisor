// @vitest-environment node
import './no-fsync'
import { copyFileSync, existsSync, mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, it, expect } from 'vitest'
import { openLedger } from '../../../../evals/cy/ledger'
import { runTasks, type EvalTask } from '../../../../evals/cy/runner'
import { loadCases } from '../../../../evals/cy/case-schema'
import {
  EXIT_CAP_REACHED,
  EXIT_OK,
  EXIT_REFUSED,
  main,
  type ProcessHooks,
} from '../../../../evals/cy/cli'
import { withVerifiedMeasurement } from './verified'
import { EVAL_CONFIG, type EvalConfig, type ModelPrice } from '../../../../evals/cy/config'
import type { ModelRequest } from '../../../../evals/cy/request'
import type { EvalClient, ModelResponse } from '../../../../evals/cy/runner'

/**
 * A request's newest user words: the last text part of its newest message
 * (cybond-specs#52: a turn's context block opens that message, ahead of them).
 */
function lastWords(request: ModelRequest): string {
  const content = request.messages.at(-1)!.content
  if (typeof content === 'string') return content
  const last = content.at(-1)
  return last?.type === 'text' ? last.text : ''
}

/**
 * Case blocks: a sweep spends a case at a time, so a cap stop leaves only
 * whole cases (every model and repeat), and a case a crash left incomplete is
 * dropped from grading until a re-run completes it.
 */

const EVAL_DIR = path.resolve(__dirname, '../../../../evals/cy')
/** Test-only copies of cases: a change to the shipped fixtures moves nothing pinned here. */
const TEST_CASES = path.resolve(__dirname, 'cases')
const ENV = { CY_EVAL_ANTHROPIC_KEY: 'test-key-not-real' }
const MICRO = 1_000_000
const PRICE: ModelPrice = {
  verified: '2031-01',
  inputPerMTok: 1000,
  outputPerMTok: 10_000,
  cacheWritePerMTok: 200,
  cacheReadPerMTok: 100,
}
const CONFIG: EvalConfig = {
  ...EVAL_CONFIG,
  capUsd: 1_000_000,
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
const TURNS_PER_CASE = 4
const FIXTURES = [
  'plain-advice-no-tool.json',
  'propose-event-weekly.json',
  'fixed-event-left-alone.json',
]
const NO_PROC: ProcessHooks = {
  pid: 4242,
  once: () => undefined,
  off: () => undefined,
  exit: () => undefined,
}

function casesDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'cy-block-cases-'))
  for (const name of FIXTURES) copyFileSync(path.join(TEST_CASES, name), path.join(dir, name))
  return dir
}

/** A reply billed at everything the request reserved: the dearest a turn can be. */
function maximal(request: ModelRequest): ModelResponse {
  return {
    text: 'Pottery class is at 18:00 on Thursday.',
    toolCalls: [],
    finishReason: 'stop',
    rawFinishReason: undefined,
    servedModel: request.model,
    usage: {
      inputTokens: request.estimatedInputTokens,
      outputTokens: request.maxOutputTokens,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    },
  }
}

interface Run {
  readonly code: number
  readonly lines: string[]
  readonly sent: ModelRequest[]
}

async function run(argv: string[], client?: EvalClient, config: EvalConfig = CONFIG): Promise<Run> {
  const lines: string[] = []
  const sent: ModelRequest[] = []
  const inner = client ?? { send: async (request) => maximal(request) }
  const code = await main({
    argv: withVerifiedMeasurement(argv, config),
    env: ENV,
    out: (line) => lines.push(line),
    createClient: () => ({
      send: async (request) => {
        sent.push(request)
        return inner.send(request)
      },
    }),
    evalDir: EVAL_DIR,
    proc: NO_PROC,
    config,
  })
  return { code, lines, sent }
}

function dollars(lines: readonly string[], label: string): number {
  const line = lines.find((candidate) => candidate.startsWith(label))
  return Number(/\$([\d.]+)/.exec(line ?? '')![1])
}

function recorded(results: string): { caseId: string; model: string; repeat: number }[] {
  return readFileSync(path.join(results, 'turns.jsonl'), 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line))
}

describe('case blocks', () => {
  it('a cap stop leaves only whole cases and says how many ran and how many did not start', async () => {
    const cases = casesDir()
    const results = mkdtempSync(path.join(tmpdir(), 'cy-block-'))
    const base = ['sweep', '--cases', cases, '--results', results]
    const total = dollars((await run(base)).lines, 'Worst case total:')
    // Room for one whole case with its grading reserve, and half of a second.
    const cap = String((total / 2).toFixed(4))

    const stopped = await run([...base, '--cap-usd', cap, '--confirm-spend'])

    expect(stopped.code).toBe(EXIT_CAP_REACHED)
    expect(stopped.sent).toHaveLength(TURNS_PER_CASE)
    const turns = recorded(results)
    expect(turns).toHaveLength(TURNS_PER_CASE)
    expect(new Set(turns.map((turn) => turn.caseId)).size).toBe(1)
    expect(new Set(turns.map((turn) => `${turn.model}:${turn.repeat}`)).size).toBe(TURNS_PER_CASE)
    expect(stopped.lines.join('\n')).toMatch(
      /Cases: 1 whole \(every model and repeat recorded\), 0 incomplete \(dropped[^)]*\), 2 not started\./,
    )
    expect(stopped.lines.join('\n')).toContain('Spend cap reached: 8 request(s) not sent.')
    const ledger = JSON.parse(readFileSync(path.join(results, 'ledger.json'), 'utf8'))
    expect(ledger.spentMicroUsd).toBeLessThanOrEqual(Number(cap) * MICRO)
  })

  it('a resumed run completes the incomplete case first, and until then it is reported as dropped', async () => {
    const cases = casesDir()
    const results = mkdtempSync(path.join(tmpdir(), 'cy-block-'))
    const last = loadCases(cases).at(-1)!
    // What a crash leaves: one finished turn of the last case, nothing else.
    writeFileSync(
      path.join(results, 'turns.jsonl'),
      `${JSON.stringify({ key: `turn:model-a:${last.id}:1`, model: 'model-a', caseId: last.id, repeat: 1, text: 'Ok.', toolCalls: [], finishReason: 'stop' })}\n`,
    )
    writeFileSync(
      path.join(results, 'ledger.json'),
      JSON.stringify({
        version: 2,
        capMicroUsd: 1_000_000 * MICRO,
        spentMicroUsd: 0,
        open: [],
        entries: [],
      }),
    )
    const base = ['--cases', cases, '--results', results]

    const dryGrade = await run(['grade', ...base])
    expect(dryGrade.code).toBe(EXIT_OK)
    expect(dryGrade.lines.join('\n')).toContain(
      'Dropped: 1 incomplete case(s) (not every model and repeat recorded), 1 turn(s) left out of the checks and the grading.',
    )
    expect(dryGrade.lines).toContain('Planned requests: 0 (at most 0 with retries)')

    const resumed = await run(['sweep', ...base, '--concurrency', '1', '--confirm-spend'])

    expect(resumed.code).toBe(EXIT_OK)
    expect(resumed.sent).toHaveLength(3 * TURNS_PER_CASE - 1)
    for (const request of resumed.sent.slice(0, TURNS_PER_CASE - 1)) {
      expect(lastWords(request)).toContain(last.userTurn)
    }
    expect(resumed.lines.join('\n')).toMatch(
      /Cases: 3 whole [^,]*, 0 incomplete [^,]*, 0 not started\./,
    )
    const grade = await run(['grade', ...base])
    expect(grade.lines.join('\n')).toContain('Dropped: 0 incomplete case(s)')
  })

  it('a turn that failed leaves its case incomplete, and the sweep says so', async () => {
    const cases = casesDir()
    const results = mkdtempSync(path.join(tmpdir(), 'cy-block-'))
    const first = loadCases(cases)[0]!
    let failed = false
    const client: EvalClient = {
      send: async (request) => {
        if (!failed && lastWords(request).includes(first.userTurn)) {
          failed = true
          throw new Error('overloaded')
        }
        return maximal(request)
      },
    }

    const swept = await run(
      ['sweep', '--cases', cases, '--results', results, '--confirm-spend'],
      client,
    )

    expect(swept.code).toBe(EXIT_OK)
    expect(swept.lines.join('\n')).toMatch(
      /Cases: 2 whole [^,]*, 1 incomplete \(dropped[^)]*\), 0 not started\./,
    )
  })
})

describe('grading reserve', () => {
  function readLedgerFile(results: string): {
    capMicroUsd: number
    spentMicroUsd: number
    holds?: { kind: string; label: string; microUsd: number }[]
  } {
    return JSON.parse(readFileSync(path.join(results, 'ledger.json'), 'utf8'))
  }

  it('prints turns, grading reserve and total on separate lines of a dry run', async () => {
    const { lines } = await run([
      'sweep',
      '--cases',
      casesDir(),
      '--results',
      path.join(tmpdir(), 'cy-none'),
    ])
    const at = lines.findIndex((line) => line.startsWith('Worst case: $'))
    expect(lines[at + 1]).toMatch(/^Grading reserve: \$\d+\.\d{4} /)
    expect(lines[at + 2]).toMatch(
      /^Worst case total: \$\d+\.\d{4} \(worst case: turns \+ grading reserve\)$/,
    )
    expect(dollars(lines, 'Worst case total:')).toBeCloseTo(
      dollars(lines, 'Worst case: $') + dollars(lines, 'Grading reserve:'),
      3,
    )
  })

  it('is held per case as its own kind by the sweep, and used up and released by grade', async () => {
    const cases = casesDir()
    const results = mkdtempSync(path.join(tmpdir(), 'cy-reserve-'))
    const base = ['--cases', cases, '--results', results]

    await run(['sweep', ...base, '--confirm-spend'])
    const held = readLedgerFile(results).holds!
    expect(held.map((hold) => hold.kind)).toEqual(['grading', 'grading', 'grading'])
    expect(new Set(held.map((hold) => hold.label))).toEqual(
      new Set(loadCases(cases).map(({ id }) => id)),
    )
    const resweep = await run(['sweep', ...base])
    expect(dollars(resweep.lines, 'Grading reserve:')).toBe(0)

    const graded = await run(['grade', ...base, '--confirm-spend'])

    expect(graded.code).toBe(EXIT_OK)
    expect(graded.sent).toHaveLength(3 * TURNS_PER_CASE)
    expect(readLedgerFile(results).holds).toBeUndefined()
    expect(graded.lines).toContain(
      'Grading reserve still held: $0.0000 (for turns not graded yet).',
    )
  })

  it('keeps measure + sweep + grade under one cap when every request is billed its maximum', async () => {
    const cases = casesDir()
    const results = mkdtempSync(path.join(tmpdir(), 'cy-reserve-'))
    const base = ['--cases', cases, '--results', results]
    const total = dollars((await run(['sweep', ...base])).lines, 'Worst case total:')
    // Room after the measure for one case but not two. At 0.9 main had $1.06 to spare,
    // so the bytes proposeAction needs to write directly left no room for a case.
    const cap = ['--cap-usd', (total * 0.95).toFixed(4)]
    const capMicro = Math.floor(Number(cap[1]) * MICRO)

    expect((await run(['measure', ...base, ...cap, '--confirm-spend'])).code).toBe(EXIT_OK)
    expect(readLedgerFile(results).spentMicroUsd).toBeLessThanOrEqual(capMicro)
    // Without the measurement the sweep keeps the full reservation and stops at the cap mid-way.
    rmSync(path.join(results, 'measurement.json'))
    const swept = await run(['sweep', ...base, ...cap, '--confirm-spend'])
    expect(swept.code).toBe(EXIT_CAP_REACHED)
    const turns = recorded(results)
    expect(turns.length % TURNS_PER_CASE).toBe(0)
    expect(turns.length).toBeGreaterThan(0)
    // No free budget at all from here on: grading can only be paid from the reserve.
    const file = path.join(results, 'ledger.json')
    const before = readLedgerFile(results)
    const tight = before.spentMicroUsd + before.holds!.reduce((sum, hold) => sum + hold.microUsd, 0)
    expect(tight).toBeLessThanOrEqual(capMicro)
    writeFileSync(file, JSON.stringify({ ...before, capMicroUsd: tight }))
    const graded = await run(['grade', ...base, ...cap, '--confirm-spend'])

    // Every completed turn is graded inside the cap: the reserve was held back for it.
    expect(graded.code).toBe(EXIT_OK)
    expect(graded.sent).toHaveLength(turns.length)
    const ledger = readLedgerFile(results)
    expect(ledger.capMicroUsd).toBe(tight)
    expect(ledger.spentMicroUsd).toBeLessThanOrEqual(tight)
  })

  it('refuses a turn it has neither reserve nor headroom for, in a ledger written before holds existed', async () => {
    const cases = casesDir()
    const results = mkdtempSync(path.join(tmpdir(), 'cy-reserve-'))
    const base = ['--cases', cases, '--results', results]
    await run(['sweep', ...base, '--confirm-spend'])
    const file = path.join(results, 'ledger.json')
    const { holds, ...old } = JSON.parse(readFileSync(file, 'utf8'))
    expect(holds).toHaveLength(3)
    // No reserve, and a cent of room: less than any grader call can cost.
    writeFileSync(file, JSON.stringify({ ...old, capMicroUsd: old.spentMicroUsd + 10_000 }))

    const graded = await run(['grade', ...base, '--confirm-spend'])

    expect(graded.code).toBe(EXIT_CAP_REACHED)
    expect(graded.sent).toEqual([])
    expect(graded.lines.join('\n')).toContain('Spend cap reached: 12 request(s) not sent.')
    expect(readLedgerFile(results).spentMicroUsd).toBe(old.spentMicroUsd)
  })
})

describe('measured reservation', () => {
  /** 50 output tokens a turn; every request after the first reads the prefix from the cache. */
  function modest(): EvalClient {
    let n = 0
    return {
      send: async (request) => {
        n += 1
        const usage = {
          inputTokens: 100,
          outputTokens: 50,
          cacheReadTokens: n > 1 ? 600 : 0,
          cacheWriteTokens: n > 1 ? 0 : 600,
        }
        return { ...maximal(request), usage }
      },
    }
  }
  const WIDE: EvalConfig = {
    ...CONFIG,
    sweepModels: ['model-a', 'model-b', 'model-c'],
    prices: { ...CONFIG.prices, 'model-c': PRICE },
    minCacheablePrefixTokens: { 'model-a': 512, 'model-b': 512, 'model-c': 1024 },
  }

  async function measured(
    config: EvalConfig = CONFIG,
    extra: string[] = [],
  ): Promise<Run & { base: string[]; results: string }> {
    const results = mkdtempSync(path.join(tmpdir(), 'cy-measured-'))
    const base = ['--cases', casesDir(), '--results', results]
    const ran = await run(['measure', ...base, ...extra, '--confirm-spend'], modest(), config)
    return { ...ran, base, results }
  }

  it('measure writes measurement.json, says per model whether the prefix caches, and forecasts the planned shape', async () => {
    const m = await measured(WIDE, ['--cases-planned', '30'])

    expect(m.code).toBe(EXIT_OK)
    const file = JSON.parse(readFileSync(path.join(m.results, 'measurement.json'), 'utf8'))
    expect(file.version).toBe(1)
    expect(file.models['model-a'].prefixCachedOnSecondRequest).toBe(true)
    expect(file.models['model-a'].requests).toHaveLength(4)
    expect(file.models['model-a'].requests[1]).toMatchObject({
      inputTokens: 100,
      cacheWriteTokens: 0,
      cacheReadTokens: 600,
      outputTokens: 50,
    })
    expect(file.models['model-a'].requests[0].estimatedInputTokens).toBeGreaterThan(1000)
    const text = m.lines.join('\n')
    // Every sweep model is measured on its own turns, so each reports its own cache result.
    for (const [model, minimum] of [
      ['model-a', 512],
      ['model-b', 512],
      ['model-c', 1024],
    ] as const) {
      expect(text).toContain(
        `Prefix cached on ${model} (minimum cacheable prefix: ${minimum} tokens): yes (a request after the first read from the cache)`,
      )
      expect(file.models[model].requests).toHaveLength(4)
    }
    expect(text).toContain('Forecast for 30 case(s) x 3 model(s) x 2 repeat(s)')
    expect(text).toContain('model-a: 60 turns x ')
    // Grading is priced from the one measured grader call, once per turn.
    expect(text).toMatch(
      /grading by grader: 180 call\(s\) x \$\d+\.\d{4} \(the measured grader call\)/,
    )
    expect(text).toContain('Sweep forecast for 30 case(s) x 3 model(s) x 2 repeat(s)')
  })

  it('a sweep in the same directory, or given --measurement, prints both forecasts and sizes its holds from the measured one', async () => {
    const m = await measured()
    const fromFile = ['--measurement', path.join(m.results, 'measurement.json')]
    const elsewhere = ['--cases', m.base[1]!, '--results', path.join(tmpdir(), 'cy-none')]

    for (const args of [m.base, [...elsewhere, ...fromFile]]) {
      const { lines, code } = await run(['sweep', ...args])
      expect(code).toBe(EXIT_OK)
      const at = lines.findIndex((line) => line.startsWith('Worst case total:'))
      expect(lines[at + 1]).toMatch(
        /^Measured turns: \$[\d.]+ \(.*largest of that model's own measured usage x 1\.5, never above 100 output tokens, one attempt per turn: a retry is paid from free budget or not sent; with 4 measured requests per model the p95 is the largest\)/,
      )
      // The measurement sizes the holds; every request is still reserved at its full worst case.
      expect(lines[at + 1]).toContain(
        "held per request at the largest of that model's own measured usage x 1.5",
      )
      expect(lines[at + 1]).toContain('each request is still reserved at its full worst case')
      expect(lines[at + 2]).toMatch(/^Measured grading reserve: \$/)
      expect(lines[at + 3]).toMatch(/^Measured total: \$/)
      expect(dollars(lines, 'Measured total:')).toBeLessThan(dollars(lines, 'Worst case total:'))
      expect(dollars(lines, 'Measured turns:')).toBeLessThan(dollars(lines, 'Worst case: $'))
    }
    const plain = await run(['sweep', ...elsewhere])
    expect(plain.lines.join('\n')).not.toContain('Measured')
  })

  it('refuses to start, without trimming, when the measured forecast for the shape is above the cap', async () => {
    const m = await measured()
    const need = dollars((await run(['sweep', ...m.base])).lines, 'Measured total:')
    const cap = ['--cap-usd', (need * 0.9).toFixed(4)]

    for (const flags of [[], ['--confirm-spend']]) {
      const stopped = await run(['sweep', ...m.base, ...cap, ...flags])
      expect(stopped.code).toBe(EXIT_CAP_REACHED)
      expect(stopped.sent).toEqual([])
      expect(stopped.lines.at(-1)).toMatch(
        /^Measured forecast exceeds the cap .*: nothing is sent\. Stop and report the forecasts above; the sweep does not trim cases on its own\.$/,
      )
    }
    expect(existsSync(path.join(m.results, 'turns.jsonl'))).toBe(false)
  })

  it('charges a request billed above its measured reservation in full, without blocking the directory', async () => {
    const m = await measured()

    const swept = await run(['sweep', ...m.base, '--confirm-spend'])

    expect(swept.code).toBe(EXIT_OK)
    expect(swept.sent).toHaveLength(3 * TURNS_PER_CASE)
    for (const request of swept.sent) expect(request.maxOutputTokens).toBe(CONFIG.maxOutputTokens)
    const ledger = JSON.parse(readFileSync(path.join(m.results, 'ledger.json'), 'utf8'))
    expect(ledger.blocked).toBeUndefined()
    expect(
      ledger.entries.filter((entry: { overReservation?: boolean }) => entry.overReservation),
    ).toEqual([])
  })

  describe('a model is sized only from its own measured requests', () => {
    /** A measurement as an earlier `measure` wrote it: the one model, no probe field. */
    const OLD_FORMAT = {
      version: 1,
      models: {
        'model-a': {
          prefixCachedOnSecondRequest: true,
          requests: [
            {
              estimatedInputTokens: 4000,
              inputTokens: 100,
              cacheWriteTokens: 0,
              cacheReadTokens: 600,
              outputTokens: 50,
            },
          ],
        },
      },
    }
    const BOTH_MEASURED = {
      ...OLD_FORMAT,
      models: { ...OLD_FORMAT.models, 'model-b': OLD_FORMAT.models['model-a'] },
    }

    function dryWith(file: object): Promise<Run> {
      const dir = mkdtempSync(path.join(tmpdir(), 'cy-bounds-'))
      const named = path.join(dir, 'measurement.json')
      writeFileSync(named, JSON.stringify(file))
      return run([
        'sweep',
        '--cases',
        casesDir(),
        '--results',
        path.join(dir, 'out'),
        '--measurement',
        named,
      ])
    }

    it('still loads a measurement file written before every model was measured', async () => {
      const ran = await dryWith(OLD_FORMAT)

      expect(ran.code).toBe(EXIT_OK)
      expect(dollars(ran.lines, 'Measured total:')).toBeGreaterThan(0)
    })

    it('holds a model with no measured requests at its full worst case, and says so', async () => {
      const partial = await dryWith(OLD_FORMAT)
      const both = await dryWith(BOTH_MEASURED)

      // Two models, one attempt each: half of the worst case is model-b's, at its full reservation.
      const halfWorst = dollars(partial.lines, 'Worst case: $') / 2
      const measuredHalf = dollars(both.lines, 'Measured turns:') / 2
      expect(dollars(partial.lines, 'Measured turns:')).toBeCloseTo(measuredHalf + halfWorst, 3)
      expect(dollars(partial.lines, 'Measured turns:')).toBeGreaterThan(
        dollars(both.lines, 'Measured turns:'),
      )
      expect(partial.lines.join('\n')).toContain(
        'Not measured, held at the full worst case (estimated input, 100 output tokens): model-b',
      )
      expect(both.lines.join('\n')).not.toContain('Not measured')
    })
  })

  it('refuses a measurement file that is not one', async () => {
    const m = await measured()
    writeFileSync(path.join(m.results, 'measurement.json'), '{"version":1}')
    const bad = await run(['sweep', ...m.base])
    expect(bad.code).toBe(EXIT_REFUSED)
    expect(bad.lines.at(-1)).toContain('is not a measurement file')
    const missing = await run([
      'sweep',
      ...m.base,
      '--measurement',
      path.join(m.results, 'none.json'),
    ])
    expect(missing.code).toBe(EXIT_REFUSED)
  })

  it('stops mid-case when the bills run far above the measurement, and grade drops that case whole', async () => {
    // One case, one request at a time: 4 turns, each billed its full reservation, far above the measured one.
    const cases = mkdtempSync(path.join(tmpdir(), 'cy-one-case-'))
    copyFileSync(path.join(TEST_CASES, FIXTURES[0]!), path.join(cases, FIXTURES[0]!))
    const results = mkdtempSync(path.join(tmpdir(), 'cy-measured-'))
    const base = ['--cases', cases, '--results', results, '--concurrency', '1']
    expect((await run(['measure', ...base, '--confirm-spend'], modest())).code).toBe(EXIT_OK)
    const ledgerFile = (): { spentMicroUsd: number; blocked?: unknown } =>
      JSON.parse(readFileSync(path.join(results, 'ledger.json'), 'utf8'))
    const measureSpent = ledgerFile().spentMicroUsd / MICRO
    const dry = (await run(['sweep', ...base])).lines
    const perTurnFull = dollars(dry, 'Worst case: $') / TURNS_PER_CASE
    const perTurnMeasured = dollars(dry, 'Measured turns:') / TURNS_PER_CASE
    expect(perTurnFull).toBeGreaterThan(4 * perTurnMeasured)
    // The case may start once its measured hold and one full bill fit (1 x the gap). A second
    // full bill needs 2 x the gap, so at 1.5 x the hard gate refuses the second turn.
    const gap = perTurnFull - perTurnMeasured
    const capUsd = measureSpent + dollars(dry, 'Measured total:') + 1.5 * gap
    const cap = ['--cap-usd', capUsd.toFixed(6)]

    const swept = await run(['sweep', ...base, ...cap, '--confirm-spend'])

    expect(swept.code).toBe(EXIT_CAP_REACHED)
    expect(swept.sent).toHaveLength(1)
    expect(recorded(results)).toHaveLength(1)
    expect(swept.lines.join('\n')).toMatch(/Cases: 0 whole \([^)]*\), 1 incomplete \(dropped/)
    expect(swept.lines.join('\n')).toContain('Spend cap reached: 3 request(s) not sent.')
    const afterSweep = ledgerFile()
    expect(afterSweep.blocked).toBeUndefined()
    expect(afterSweep.spentMicroUsd).toBeLessThanOrEqual(Math.floor(Number(cap[1]) * MICRO))
    // The one bill was the full reservation, not the measured one.
    expect((afterSweep.spentMicroUsd / MICRO - measureSpent) / perTurnFull).toBeCloseTo(1, 1)

    const graded = await run(['grade', ...base, ...cap, '--confirm-spend'])

    expect(graded.sent).toEqual([])
    expect(graded.lines.join('\n')).toMatch(
      /Dropped: 1 incomplete case\(s\) \(not every model and repeat recorded\), 1 turn\(s\) left out of the checks and the grading\./,
    )
    expect(graded.lines.join('\n')).toContain('Deterministic checks: 0 of 0 turns pass')
    expect(existsSync(path.join(results, 'grades.jsonl'))).toBe(false)
    expect(ledgerFile().spentMicroUsd).toBe(afterSweep.spentMicroUsd)
  })
})

describe('retries', () => {
  const RETRY: EvalConfig = { ...CONFIG, maxRetries: 1 }
  const TURNS = FIXTURES.length * TURNS_PER_CASE

  interface LedgerFile {
    readonly spentMicroUsd: number
    readonly holds?: { kind: string; label: string; microUsd: number }[]
  }

  function ledgerFile(results: string): LedgerFile {
    return JSON.parse(readFileSync(path.join(results, 'ledger.json'), 'utf8'))
  }

  function heldMicro(ledger: LedgerFile): number {
    return (ledger.holds ?? []).reduce((sum, hold) => sum + hold.microUsd, 0)
  }

  /** Every request fails on its first attempt and is answered, at its maximum, on the second. */
  function failsOnce(): EvalClient {
    let calls = 0
    return {
      send: async (request) => {
        calls += 1
        if (calls % 2 === 1) throw new Error('overloaded')
        return maximal(request)
      },
    }
  }

  it('forecasts every request at each attempt it may take', async () => {
    const base = ['sweep', '--cases', casesDir(), '--results', path.join(tmpdir(), 'cy-none')]

    const once = (await run(base)).lines
    const twice = (await run(base, undefined, RETRY)).lines

    expect(once).toContain(`Planned requests: ${TURNS} (at most ${TURNS} with retries)`)
    expect(twice).toContain(`Planned requests: ${TURNS} (at most ${2 * TURNS} with retries)`)
    expect(dollars(once, 'Worst case: $')).toBeGreaterThan(0)
    expect(dollars(twice, 'Worst case: $')).toBeCloseTo(2 * dollars(once, 'Worst case: $'), 3)
    // One grader attempt is held per turn whatever the retry policy: a grader retry is paid from free budget.
    expect(dollars(once, 'Grading reserve:')).toBeGreaterThan(0)
    expect(dollars(twice, 'Grading reserve:')).toBeCloseTo(dollars(once, 'Grading reserve:'), 3)
  })

  it('holds one attempt per turn, and a first-attempt bill leaves nothing held for the turns', async () => {
    const results = mkdtempSync(path.join(tmpdir(), 'cy-retry-'))
    const base = ['--cases', casesDir(), '--results', results]
    const dry = (await run(['sweep', ...base], undefined, RETRY)).lines

    const swept = await run(['sweep', ...base, '--confirm-spend'], undefined, RETRY)

    expect(swept.code).toBe(EXIT_OK)
    // No request failed, so none was sent twice.
    expect(swept.sent).toHaveLength(TURNS)
    const ledger = ledgerFile(results)
    // Each turn was billed one full attempt: half of the worst case, which counts every attempt.
    expect(ledger.spentMicroUsd / MICRO).toBeCloseTo(dollars(dry, 'Worst case: $') / 2, 3)
    // Nothing is still held for a turn: only the grading reserve remains.
    expect(ledger.holds!.map((hold) => hold.kind)).toEqual(['grading', 'grading', 'grading'])
    expect(heldMicro(ledger) / MICRO).toBeCloseTo(dollars(dry, 'Grading reserve:'), 3)

    const graded = await run(['grade', ...base, '--confirm-spend'], undefined, RETRY)

    expect(graded.code).toBe(EXIT_OK)
    expect(graded.sent).toHaveLength(TURNS)
    expect(ledgerFile(results).holds).toBeUndefined()
  })

  it('the measured turns hold is the same whatever the retry policy: one attempt per turn', async () => {
    const results = mkdtempSync(path.join(tmpdir(), 'cy-retry-'))
    const base = ['--cases', casesDir(), '--results', results]
    expect((await run(['measure', ...base, '--confirm-spend'])).code).toBe(EXIT_OK)

    const once = (await run(['sweep', ...base])).lines
    const twice = (await run(['sweep', ...base], undefined, RETRY)).lines

    expect(dollars(twice, 'Measured turns:')).toBeCloseTo(dollars(once, 'Measured turns:'), 4)
    // The worst case still counts every attempt.
    expect(dollars(twice, 'Worst case: $')).toBeCloseTo(2 * dollars(once, 'Worst case: $'), 3)
  })

  describe('a retry is paid from free budget only', () => {
    const ONE_CASE = (): string[] => {
      const cases = mkdtempSync(path.join(tmpdir(), 'cy-one-case-'))
      copyFileSync(path.join(TEST_CASES, FIXTURES[0]!), path.join(cases, FIXTURES[0]!))
      return [
        '--cases',
        cases,
        '--results',
        mkdtempSync(path.join(tmpdir(), 'cy-retry-')),
        '--concurrency',
        '1',
      ]
    }
    /** The first request fails; every other is answered at its maximum. */
    function failsFirst(): EvalClient {
      let calls = 0
      return {
        send: async (request) => {
          calls += 1
          if (calls === 1) throw new Error('overloaded')
          return maximal(request)
        },
      }
    }
    const resultsOf = (base: string[]): string => base[3]!

    it('does not send a retry that does not fit, and its case is incomplete and dropped whole', async () => {
      const base = ONE_CASE()
      const dry = (await run(['sweep', ...base], undefined, RETRY)).lines
      const perAttempt = dollars(dry, 'Worst case: $') / (2 * TURNS_PER_CASE)
      // Room for one attempt of every turn and the grading reserve, and less than one more attempt.
      const capUsd =
        dollars(dry, 'Worst case total:') - dollars(dry, 'Worst case: $') / 2 + perAttempt / 2
      const cap = ['--cap-usd', capUsd.toFixed(4)]

      const swept = await run(['sweep', ...base, ...cap, '--confirm-spend'], failsFirst(), RETRY)

      expect(swept.code).toBe(EXIT_CAP_REACHED)
      // The failed first attempt was sent; its retry was not; the other three turns were.
      expect(swept.sent).toHaveLength(TURNS_PER_CASE)
      expect(recorded(resultsOf(base))).toHaveLength(TURNS_PER_CASE - 1)
      const text = swept.lines.join('\n')
      expect(text).toContain('1 of them a retry')
      expect(text).toMatch(/Cases: 0 whole \([^)]*\), 1 incomplete \(dropped/)

      const graded = await run(['grade', ...base, ...cap, '--confirm-spend'], undefined, RETRY)

      expect(graded.sent).toEqual([])
      expect(graded.lines.join('\n')).toMatch(
        /Dropped: 1 incomplete case\(s\) \(not every model and repeat recorded\), 3 turn\(s\) left out/,
      )
    })

    it('sends a retry that fits, from free budget, and the case is whole', async () => {
      const base = ONE_CASE()
      const dry = (await run(['sweep', ...base], undefined, RETRY)).lines
      const cap = ['--cap-usd', (dollars(dry, 'Worst case total:') + 0.0001).toFixed(4)]

      const swept = await run(['sweep', ...base, ...cap, '--confirm-spend'], failsFirst(), RETRY)

      expect(swept.code).toBe(EXIT_OK)
      expect(swept.sent).toHaveLength(TURNS_PER_CASE + 1)
      expect(recorded(resultsOf(base))).toHaveLength(TURNS_PER_CASE)
      expect(swept.lines.join('\n')).toMatch(/Cases: 1 whole/)
    })
  })

  it('ends inside a cap sized for every attempt when every request fails once', async () => {
    const results = mkdtempSync(path.join(tmpdir(), 'cy-retry-'))
    const base = ['--cases', casesDir(), '--results', results, '--concurrency', '1']
    const total = dollars(
      (await run(['sweep', ...base], undefined, RETRY)).lines,
      'Worst case total:',
    )
    // The printed total is rounded to four places: one unit in the last covers the rounding.
    const cap = ['--cap-usd', (total + 0.0001).toFixed(4)]
    const capMicro = Math.round(Number(cap[1]) * MICRO)

    const swept = await run(['sweep', ...base, ...cap, '--confirm-spend'], failsOnce(), RETRY)

    expect(swept.code).toBe(EXIT_OK)
    expect(swept.sent).toHaveLength(2 * TURNS)
    expect(recorded(results)).toHaveLength(TURNS)
    const afterSweep = ledgerFile(results)
    // Both attempts of every turn were charged in full, and the grading reserve is still whole.
    expect(afterSweep.spentMicroUsd + heldMicro(afterSweep)).toBeLessThanOrEqual(capMicro)
    expect(capMicro - afterSweep.spentMicroUsd - heldMicro(afterSweep)).toBeLessThan(0.0002 * MICRO)

    const graded = await run(['grade', ...base, ...cap, '--confirm-spend'], failsOnce(), RETRY)

    // One grader attempt per turn is held and nothing is free: no retry is sent, and after
    // each refused retry the worker goes on to the next turn, paid from its own share.
    expect(graded.code).toBe(EXIT_CAP_REACHED)
    expect(graded.sent).toHaveLength(TURNS)
    expect(graded.lines.join('\n')).toContain(`${TURNS / 2} of them a retry`)
    const afterGrade = ledgerFile(results)
    expect(afterGrade.spentMicroUsd + heldMicro(afterGrade)).toBeLessThanOrEqual(capMicro)
  })
})

describe('the one-attempt turn hold, driven through the runner', () => {
  it('pays only the first attempt of each turn from the hold; a retry draws nothing from it', async () => {
    const W = 5 * MICRO
    const ledger = openLedger({
      capUsd: 1000,
      prices: { 'model-a': PRICE },
      filePath: path.join(mkdtempSync(path.join(tmpdir(), 'cy-hold-')), 'ledger.json'),
    })
    expect(ledger.holdBlock('case', 3 * W, 0, 0)).toBe(true)
    const request: ModelRequest = {
      model: 'model-a',
      instructions: [],
      messages: [{ role: 'user', content: 'hi' }],
      tools: {},
      maxOutputTokens: 1,
      estimatedInputTokens: 1,
    }
    const tasks: EvalTask[] = [0, 1, 2].map((i) => ({
      key: `t${i}`,
      meta: { caseId: 'case', repeat: i },
      request,
      block: 'case',
      draw: {
        kind: 'turns' as const,
        label: 'case',
        plannedMicroUsd: W,
        firstAttemptOnly: true,
      },
    }))
    const held: number[] = []
    let sends = 0
    await runTasks({
      tasks,
      ledger,
      concurrency: 1,
      maxRetries: 2,
      startBlock: () => true,
      client: {
        // The first turn's first attempt fails, so its retry must come from free budget.
        send: async () => {
          sends += 1
          if (sends === 1) throw new Error('overloaded')
          return maximal(request)
        },
      },
      onRecord: () => held.push(ledger.heldMicro('turns', 'case')),
    })
    expect(held).toEqual([2 * W, W, 0])
  })
})
