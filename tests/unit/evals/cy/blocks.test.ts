// @vitest-environment node
import { copyFileSync, existsSync, mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, it, expect } from 'vitest'
import { loadCases } from '../../../../evals/cy/case-schema'
import {
  EXIT_CAP_REACHED,
  EXIT_OK,
  EXIT_REFUSED,
  main,
  type ProcessHooks,
} from '../../../../evals/cy/cli'
import { EVAL_CONFIG, type EvalConfig, type ModelPrice } from '../../../../evals/cy/config'
import type { ModelRequest } from '../../../../evals/cy/request'
import type { EvalClient, ModelResponse } from '../../../../evals/cy/runner'

/**
 * Case blocks: a sweep spends a case at a time, so a cap stop leaves only
 * whole cases (every model and repeat), and a case a crash left incomplete is
 * dropped from grading until a re-run completes it.
 */

const EVAL_DIR = path.resolve(__dirname, '../../../../evals/cy')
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
  for (const name of FIXTURES)
    copyFileSync(path.join(EVAL_DIR, 'fixtures', name), path.join(dir, name))
  return dir
}

/** A reply billed at everything the request reserved: the dearest a turn can be. */
function maximal(request: ModelRequest): ModelResponse {
  return {
    text: 'Pottery class is at 18:00 on Thursday.',
    toolCalls: [],
    finishReason: 'stop',
    rawFinishReason: undefined,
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
    argv,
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
      expect(request.messages.at(-1)!.content).toContain(last.userTurn)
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
        if (!failed && request.messages.at(-1)!.content.includes(first.userTurn)) {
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
    expect(lines[at + 2]).toMatch(/^Worst case total: \$\d+\.\d{4} \(turns \+ grading reserve\)$/)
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
    const cap = ['--cap-usd', (total * 0.9).toFixed(4)]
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
    expect(text).toContain(
      'Prefix on model-b (not measured; minimum cacheable prefix: 512 tokens): expected to cache (cached prefix measured on model-a: 600 tokens)',
    )
    expect(text).toContain(
      'Prefix on model-c (not measured; minimum cacheable prefix: 1024 tokens): not known to cache (cached prefix measured on model-a: 600 tokens)',
    )
    expect(text).toContain('Forecast for 30 case(s) x 3 model(s) x 2 repeat(s)')
    expect(text).toContain('model-a: 60 turns x ')
    // The grading share is sized from the measured reply (50 tokens x 1.5) and the retry policy.
    expect(text).toMatch(
      /grading reserve \(by grader: 180 call\(s\), 1 attempt\(s\) each, a reply of up to 75 tokens\): \$/,
    )
  })

  it('a sweep in the same directory, or given --measurement, prints both forecasts and reserves from the measured one', async () => {
    const m = await measured()
    const fromFile = ['--measurement', path.join(m.results, 'measurement.json')]
    const elsewhere = ['--cases', m.base[1]!, '--results', path.join(tmpdir(), 'cy-none')]

    for (const args of [m.base, [...elsewhere, ...fromFile]]) {
      const { lines, code } = await run(['sweep', ...args])
      expect(code).toBe(EXIT_OK)
      const at = lines.findIndex((line) => line.startsWith('Worst case total:'))
      expect(lines[at + 1]).toMatch(
        /^Measured turns: \$[\d.]+ \(.*largest measured usage x 1\.5, never above 100 output tokens; with 4 measured requests the p95 is the largest\)/,
      )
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

  it('refuses a measurement file that is not one', async () => {
    const m = await measured()
    writeFileSync(path.join(m.results, 'measurement.json'), '{"version":1,"models":{}}')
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
})
