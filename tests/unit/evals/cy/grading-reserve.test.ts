// @vitest-environment node
import './no-fsync'
import { copyFileSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, it, expect } from 'vitest'
import { loadCases } from '../../../../evals/cy/case-schema'
import {
  EXIT_CAP_REACHED,
  EXIT_OK,
  EXIT_SMOKE_STOP,
  main,
  type ProcessHooks,
} from '../../../../evals/cy/cli'
import { withVerifiedMeasurement } from './verified'
import { EVAL_CONFIG, type EvalConfig, type ModelPrice } from '../../../../evals/cy/config'
import { buildGraderRequest } from '../../../../evals/cy/grading'
import type { ModelRequest } from '../../../../evals/cy/request'
import type { EvalClient, ModelResponse } from '../../../../evals/cy/runner'

/**
 * The grading reserve under the owner's ruling: one grader attempt is held per
 * turn, sized from a measured grader call once there is one; a grader retry is
 * paid from free budget or not sent; the rubric prefix carries a cache
 * breakpoint; and `measure` reports the sweep's own fit figure.
 */

const EVAL_DIR = path.resolve(__dirname, '../../../../evals/cy')
/** Test-only copies of cases: a change to the shipped fixtures moves nothing pinned here. */
const TEST_CASES = path.resolve(__dirname, 'cases')
const ENV = { CY_EVAL_ANTHROPIC_KEY: 'test-key-not-real' }
const MICRO = 1_000_000
const MEASURED_MARGIN = 1.5
const PRICE: ModelPrice = {
  verified: '2031-01',
  inputPerMTok: 1000,
  outputPerMTok: 10_000,
  cacheWritePerMTok: 2000,
  cacheReadPerMTok: 100,
}
const CONFIG: EvalConfig = {
  ...EVAL_CONFIG,
  capUsd: 1_000_000,
  maxOutputTokens: 100,
  graderMaxOutputTokens: 100,
  concurrency: 1,
  maxRetries: 1,
  repeats: 2,
  measureModel: 'model-a',
  graderModel: 'grader',
  sweepModels: ['model-a', 'model-b'],
  prices: { 'model-a': PRICE, 'model-b': PRICE, grader: PRICE },
  minCacheablePrefixTokens: { grader: 1024 },
}
const TURNS_PER_CASE = 4
const TURN_REQUESTS = 4
/** The four turns on each of the two sweep models, and the grader request. */
const PLANNED_REQUESTS = 2 * TURN_REQUESTS + 1
const FIXTURES = [
  'plain-advice-no-tool.json',
  'propose-event-weekly.json',
  'fixed-event-left-alone.json',
]
const GRADE = '{"grounded":3,"responsive":3,"concise":3,"protocol":3,"rationale":"ok"}'
const NO_PROC: ProcessHooks = {
  pid: 4242,
  once: () => undefined,
  off: () => undefined,
  exit: () => undefined,
}

function casesDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'cy-reserve-cases-'))
  for (const name of FIXTURES) copyFileSync(path.join(TEST_CASES, name), path.join(dir, name))
  return dir
}

function resultsDir(): string {
  return mkdtempSync(path.join(tmpdir(), 'cy-reserve-'))
}

/** A reply billed at everything the request reserved; a grader request gets a valid grade. */
function maximal(request: ModelRequest): ModelResponse {
  return {
    text: request.model === CONFIG.graderModel ? GRADE : 'Pottery class is at 18:00 on Thursday.',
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

/** A small bill: what a real reply costs next to its reservation. */
function small(cacheWriteTokens = 0): EvalClient {
  return {
    send: async (request) => ({
      ...maximal(request),
      usage: { inputTokens: 40, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens },
    }),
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
  const line = lines.find((candidate) => candidate.trimStart().startsWith(label))
  return Number(/\$([\d.]+)/.exec(line ?? '')![1])
}

function lineOf(lines: readonly string[], label: string): string | undefined {
  return lines.find((candidate) => candidate.trimStart().startsWith(label))?.trim()
}

// A fit is stated with what it assumes, on the line itself.
const FITS =
  /: fits \(assumes every bill at or under its plan; a provider failure is charged its full worst case and can stop a case early, never past the cap\)$/
const DOES_NOT_FIT = /: does NOT fit$/

interface StoredLedger {
  readonly spentMicroUsd: number
  readonly holds?: { kind: string; label: string; microUsd: number }[]
  readonly entries: { label: string; costMicroUsd: number }[]
  readonly open: { label: string }[]
}

function ledgerOf(results: string): StoredLedger {
  return JSON.parse(readFileSync(path.join(results, 'ledger.json'), 'utf8'))
}

function gradingHolds(results: string): Map<string, number> {
  return new Map(
    (ledgerOf(results).holds ?? [])
      .filter((hold) => hold.kind === 'grading')
      .map((hold) => [hold.label, hold.microUsd]),
  )
}

/** A grader call's ledger label: `grade:turn:<model>:<case>:<repeat>`. */
const GRADER_LABEL = /^grade:turn:[^:]+:(.+):\d+$/

/** Per case, what is held for grading and how many grader calls have been reserved so far. */
interface Snapshot {
  readonly held: Map<string, number>
  readonly reserved: Map<string, number>
}

function snapshot(results: string): Snapshot {
  const { entries, open } = ledgerOf(results)
  const reserved = new Map<string, number>()
  for (const { label } of [...entries, ...open]) {
    const caseId = GRADER_LABEL.exec(label)?.[1]
    if (caseId !== undefined) reserved.set(caseId, (reserved.get(caseId) ?? 0) + 1)
  }
  return { held: gradingHolds(results), reserved }
}

function heldTotal(results: string): number {
  return (ledgerOf(results).holds ?? []).reduce((sum, hold) => sum + hold.microUsd, 0)
}

describe('rubric prefix', () => {
  it('carries a cache breakpoint on the rubric, and nothing after it does', () => {
    const [evalCase] = loadCases(TEST_CASES)
    const reply: ModelResponse = { ...maximal({ model: 'model-a' } as ModelRequest), text: 'Hi.' }

    const request = buildGraderRequest(evalCase!, reply, 'THE RUBRIC', 'grader', 100, 'high')

    expect(request.instructions).toEqual([
      {
        role: 'system',
        content: 'THE RUBRIC',
        providerOptions: { anthropic: { cacheControl: { type: 'ephemeral' } } },
      },
    ])
    expect(JSON.stringify(request.messages)).not.toContain('cacheControl')
  })
})

describe('one grader attempt held per turn', () => {
  it('the grading reserve does not grow with the retry policy', async () => {
    const base = ['sweep', '--cases', casesDir(), '--results', resultsDir()]

    const noRetry = await run(base, undefined, { ...CONFIG, maxRetries: 0 })
    const twoRetries = await run(base, undefined, { ...CONFIG, maxRetries: 2 })

    expect(dollars(noRetry.lines, 'Grading reserve:')).toBeGreaterThan(0)
    expect(dollars(twoRetries.lines, 'Grading reserve:')).toBe(
      dollars(noRetry.lines, 'Grading reserve:'),
    )
  })

  // At one in flight the worker that was refused the retry goes on to the next turn; at two
  // the other worker is free as well when the retry is refused.
  it.each(['1', '2'])(
    'a grader retry that free budget does not cover is not sent, and no other turn loses its hold (concurrency %s)',
    async (concurrency) => {
      const cases = casesDir()
      const results = resultsDir()
      const base = ['--cases', cases, '--results', results]
      expect((await run(['sweep', ...base, '--confirm-spend'])).code).toBe(EXIT_OK)
      const before = gradingHolds(results)
      // No free budget at all: the cap is what is spent and held (half a micro-dollar
      // above it, so that the cap's rounding down lands on exactly that).
      const cap = ((ledgerOf(results).spentMicroUsd + heldTotal(results) + 0.5) / MICRO).toFixed(7)
      let graderCalls = 0
      const snapshots: Snapshot[] = []
      const failsFirst: EvalClient = {
        send: async (request) => {
          snapshots.push(snapshot(results))
          graderCalls += 1
          if (graderCalls === 1) throw new Error('overloaded')
          return maximal(request)
        },
      }

      const turns = FIXTURES.length * TURNS_PER_CASE
      const concurrent = [
        ...base,
        '--cap-usd',
        cap,
        '--concurrency',
        concurrency,
        '--confirm-spend',
      ]

      const stopped = await run(['grade', ...concurrent], failsFirst)

      expect(stopped.code).toBe(EXIT_CAP_REACHED)
      // Every turn's grader call was sent once, each paid from its own share; the retry was not sent.
      expect(stopped.sent).toHaveLength(turns)
      const graderEntries = ledgerOf(results)
        .entries.map((entry) => entry.label)
        .filter((label) => label.startsWith('grade:'))
      expect(new Set(graderEntries).size).toBe(turns)
      expect(graderEntries).toHaveLength(turns)
      expect(stopped.lines.join('\n')).toMatch(
        /Spend cap reached: 1 request\(s\) not sent \(1 of them a retry: a retry is paid from free budget only/,
      )
      expect(lineOf(stopped.lines, 'Rubric grades:')).toBe(
        `Rubric grades: ${turns - 1} graded, 0 unparseable, 0 failed`,
      )
      const after = gradingHolds(results)
      // Only the failed turn's case keeps a hold.
      expect([...after.keys()]).toHaveLength(1)
      // Each grader call drew at most its own turn's share: between two sends a case's
      // hold fell by no more than one share per call reserved for it in between (at one
      // in flight, exactly one call each time).
      for (const [caseId, held] of before) {
        const perTurn = held / TURNS_PER_CASE
        let last = { held, reserved: 0 }
        for (const shot of snapshots) {
          const now = { held: shot.held.get(caseId) ?? 0, reserved: shot.reserved.get(caseId) ?? 0 }
          expect(last.held - now.held).toBeLessThanOrEqual((now.reserved - last.reserved) * perTurn)
          last = now
        }
        expect(last.reserved).toBe(TURNS_PER_CASE)
      }
      expect(ledgerOf(results).spentMicroUsd + heldTotal(results)).toBeLessThanOrEqual(
        Number(cap) * MICRO,
      )

      // The next run does not pay that turn from its siblings' holds either. The cases
      // graded whole gave their unused holds back as free budget, so the cap is lowered
      // to leave none again.
      const capAfter = (
        (ledgerOf(results).spentMicroUsd + heldTotal(results) + 0.5) /
        MICRO
      ).toFixed(7)
      const again = await run([
        'grade',
        ...base,
        '--cap-usd',
        capAfter,
        '--concurrency',
        concurrency,
        '--confirm-spend',
      ])

      expect(again.code).toBe(EXIT_CAP_REACHED)
      expect(again.sent).toHaveLength(0)
      expect(gradingHolds(results)).toEqual(after)
    },
  )

  it('a grader retry is sent when free budget covers it', async () => {
    const cases = casesDir()
    const results = resultsDir()
    const base = ['--cases', cases, '--results', results]
    await run(['sweep', ...base, '--confirm-spend'])
    let graderCalls = 0
    const failsFirst: EvalClient = {
      send: async (request) => {
        graderCalls += 1
        if (graderCalls === 1) throw new Error('overloaded')
        return maximal(request)
      },
    }

    const graded = await run(['grade', ...base, '--confirm-spend'], failsFirst)

    expect(graded.code).toBe(EXIT_OK)
    expect(graded.sent).toHaveLength(FIXTURES.length * TURNS_PER_CASE + 1)
    expect(graded.lines.join('\n')).toContain(
      `Rubric grades: ${FIXTURES.length * TURNS_PER_CASE} graded, 0 unparseable, 0 failed`,
    )
    expect(heldTotal(results)).toBe(0)
  })
})

describe('measured grader call', () => {
  it('measure sends one grader request after its turn requests and records its usage', async () => {
    const results = resultsDir()
    const argv = ['measure', '--cases', casesDir(), '--results', results]

    const dry = await run(argv)
    const measured = await run([...argv, '--confirm-spend'], small(1200))

    expect(dry.lines).toContain(
      `Planned requests: ${PLANNED_REQUESTS} (at most ${PLANNED_REQUESTS * 2} with retries)`,
    )
    expect(measured.code).toBe(EXIT_OK)
    expect(measured.sent.map((request) => request.model)).toEqual([
      ...Array.from({ length: TURN_REQUESTS }, () => 'model-a'),
      ...Array.from({ length: TURN_REQUESTS }, () => 'model-b'),
      'grader',
    ])
    // The grader request grades a measured reply with the real rubric.
    const grader = measured.sent.at(-1)!
    expect(grader.instructions[0]!.content).toBe(
      readFileSync(path.join(EVAL_DIR, 'rubric.md'), 'utf8'),
    )
    expect(JSON.stringify(grader.messages)).toContain('Pottery class is at 18:00 on Thursday.')
    const file = JSON.parse(readFileSync(path.join(results, 'measurement.json'), 'utf8'))
    expect(file.graders.grader).toMatchObject({
      inputTokens: 40,
      outputTokens: 10,
      cacheWriteTokens: 1200,
      cacheReadTokens: 0,
    })
    expect(file.models['model-a'].requests).toHaveLength(TURN_REQUESTS)
    expect(lineOf(measured.lines, 'Rubric prefix cached on grader')).toBe(
      'Rubric prefix cached on grader (minimum cacheable prefix: 1024 tokens): yes (1200 tokens written to or read from the cache)',
    )
  })

  it('says so when the rubric prefix did not cache, and when no reply could be graded', async () => {
    const argv = ['measure', '--cases', casesDir(), '--confirm-spend', '--results']

    const uncached = await run([...argv, resultsDir()], small())
    const refusedTurns = await run([...argv, resultsDir()], {
      send: async (request) => ({ ...maximal(request), finishReason: 'content-filter' }),
    })

    expect(lineOf(uncached.lines, 'Rubric prefix cached on grader')).toMatch(
      /: no \(no cache write or read reported: a prefix below the minimum is billed as plain input on every grader call\)$/,
    )
    const graderDown = await run([...argv, resultsDir()], {
      send: async (request) => {
        if (request.model === CONFIG.graderModel) throw new Error('overloaded')
        return maximal(request)
      },
    })

    expect(graderDown.lines.join('\n')).toContain(
      'Grader not measured (its request reported no usage): the grading reserve stays at its worst case.',
    )
    expect(refusedTurns.sent).toHaveLength(2 * TURN_REQUESTS)
    expect(refusedTurns.lines.join('\n')).toContain(
      'Grader not measured (no measured turn was answered): the grading reserve stays at its worst case.',
    )
  })

  it('sizes the reserve per turn at the measured grader call x 1.5, never above the worst case', async () => {
    const cases = casesDir()
    const measuredDir = resultsDir()
    const argv = ['--cases', cases, '--results', measuredDir]
    await run(['measure', ...argv, '--confirm-spend'], small())
    const graderCostMicro = (40 * PRICE.inputPerMTok + 10 * PRICE.outputPerMTok) / 1
    const turns = FIXTURES.length * TURNS_PER_CASE

    const dry = await run(['sweep', ...argv])
    const worst = await run(['sweep', '--cases', cases, '--results', resultsDir()])
    // A grader call dearer than any worst case: the reserve stops at the worst case.
    const dearFile = path.join(resultsDir(), 'dear.json')
    const stored = JSON.parse(readFileSync(path.join(measuredDir, 'measurement.json'), 'utf8'))
    writeFileSync(
      dearFile,
      JSON.stringify({
        ...stored,
        graders: { grader: { inputTokens: 10_000_000, outputTokens: 10_000 } },
      }),
    )
    const dear = await run(['sweep', ...argv, '--measurement', dearFile])

    expect(dollars(dry.lines, 'Measured grading reserve:')).toBeCloseTo(
      (turns * graderCostMicro * MEASURED_MARGIN) / MICRO,
      4,
    )
    expect(dollars(dry.lines, 'Measured grading reserve:')).toBeLessThan(
      dollars(worst.lines, 'Grading reserve:'),
    )
    expect(dollars(dear.lines, 'Measured grading reserve:')).toBeLessThanOrEqual(
      dollars(worst.lines, 'Grading reserve:'),
    )
    expect(dollars(dear.lines, 'Measured grading reserve:')).toBeGreaterThan(
      dollars(dry.lines, 'Measured grading reserve:'),
    )
  })

  it('holds that amount per turn in a confirmed sweep and grades every turn from it', async () => {
    const cases = casesDir()
    const results = resultsDir()
    const argv = ['--cases', cases, '--results', results]
    await run(['measure', ...argv, '--confirm-spend'], small())

    const swept = await run(['sweep', ...argv, '--confirm-spend'], small())
    const held = gradingHolds(results)
    const graded = await run(['grade', ...argv, '--confirm-spend'], small())

    expect(swept.code).toBe(EXIT_OK)
    const perTurn = Math.ceil(
      (40 * PRICE.inputPerMTok + 10 * PRICE.outputPerMTok) * MEASURED_MARGIN,
    )
    expect([...held.values()]).toEqual(FIXTURES.map(() => TURNS_PER_CASE * perTurn))
    expect(graded.code).toBe(EXIT_OK)
    expect(graded.lines.join('\n')).toContain(
      `Rubric grades: ${FIXTURES.length * TURNS_PER_CASE} graded, 0 unparseable, 0 failed`,
    )
    expect(heldTotal(results)).toBe(0)
  })
})

describe('one fit figure', () => {
  /** A measurement by hand: small turns and a small grader call. */
  function measurementFile(): string {
    const file = path.join(resultsDir(), 'hand.json')
    const request = { estimatedInputTokens: 4000, inputTokens: 400, outputTokens: 20 }
    writeFileSync(
      file,
      JSON.stringify({
        version: 1,
        models: {
          'model-a': { prefixCachedOnSecondRequest: false, requests: [request] },
          'model-b': { prefixCachedOnSecondRequest: false, requests: [request] },
        },
        graders: { grader: { ...request, inputTokens: 40, outputTokens: 10 } },
        probe: { failures: [], verified: [...CONFIG.sweepModels, CONFIG.graderModel] },
      }),
    )
    return file
  }

  /** The smoke grading `measure` adds to the sweep's figure (smoke runs first, from the same cap), in micro-dollars. */
  async function smokeMicro(
    shape: readonly string[],
    config: EvalConfig = CONFIG,
  ): Promise<number> {
    const measure = await run(['measure', ...shape, '--results', resultsDir()], undefined, config)
    return Math.round(dollars(measure.lines, 'Smoke grading:') * MICRO)
  }

  it('measure prints the measured total a dry sweep prints, and the verdict the sweep acts on once smoke is paid', async () => {
    const shape = ['--cases', casesDir(), '--measurement', measurementFile(), '--results']
    const open = await run(['sweep', ...shape, resultsDir()])
    const total = dollars(open.lines, 'Measured total:')
    const margin = dollars(open.lines, 'In-flight margin:')
    const smoke = (await smokeMicro(shape.slice(0, -1))) / MICRO
    expect(smoke).toBeGreaterThan(0)
    const below = (Math.floor((total + margin) * 10_000) / 10_000 - 0.0001).toFixed(4)
    const above = (Math.ceil((total + margin) * 10_000) / 10_000).toFixed(4)

    for (const [cap, verdict, code] of [
      [below, DOES_NOT_FIT, EXIT_CAP_REACHED],
      [above, FITS, EXIT_OK],
    ] as const) {
      const sweep = await run(['sweep', ...shape, resultsDir(), '--cap-usd', cap])
      // The same cap with the smoke's spend on top: what is left for the sweep once smoke has run.
      const measureCap = (Number(cap) + smoke).toFixed(4)
      const measure = await run(['measure', ...shape, resultsDir(), '--cap-usd', measureCap])

      expect(sweep.code).toBe(code)
      expect(dollars(measure.lines, 'Measured total:')).toBe(total)
      expect(dollars(measure.lines, 'Worst case total:')).toBe(
        dollars(sweep.lines, 'Worst case total:'),
      )
      const fit = lineOf(measure.lines, 'Sweep fit:')
      expect(fit).toMatch(
        new RegExp(
          `^Sweep fit: measured total \\$${total.toFixed(4)} \\+ \\$${margin.toFixed(4)} in-flight margin `,
        ),
      )
      expect(fit).toMatch(verdict)
    }
  })

  it('counts the margin the ledger keeps free for requests in flight, so a fit is never stopped by it', async () => {
    const shape = ['--cases', casesDir(), '--measurement', measurementFile(), '--concurrency', '2']
    const open = await run(['sweep', ...shape, '--results', resultsDir()])
    const total = dollars(open.lines, 'Measured total:')
    const margin = dollars(open.lines, 'In-flight margin:')
    expect(margin).toBeGreaterThan(0)
    // Above the measured total, but short of the margin the ledger wants free beside each case.
    const between = (total + margin / 2).toFixed(4)
    const enough = (Math.ceil((total + margin) * 10_000) / 10_000).toFixed(4)

    const measure = await run([
      'measure',
      ...shape,
      '--results',
      resultsDir(),
      '--cap-usd',
      between,
    ])
    const refused = await run(
      ['sweep', ...shape, '--results', resultsDir(), '--cap-usd', between, '--confirm-spend'],
      small(),
    )
    const swept = await run(
      ['sweep', ...shape, '--results', resultsDir(), '--cap-usd', enough, '--confirm-spend'],
      small(),
    )

    expect(lineOf(measure.lines, 'Sweep fit:')).toMatch(DOES_NOT_FIT)
    expect(refused.code).toBe(EXIT_CAP_REACHED)
    expect(refused.sent).toHaveLength(0)
    expect(refused.lines.join('\n')).toContain('Measured forecast exceeds the cap')
    expect(swept.code).toBe(EXIT_OK)
    expect(swept.sent.length).toBeGreaterThan(0)
  })

  it('refuses a measurement of another request shape before it gives a forecast verdict', async () => {
    const hand = measurementFile()
    const stale = path.join(resultsDir(), 'stale.json')
    writeFileSync(
      stale,
      JSON.stringify({
        ...(JSON.parse(readFileSync(hand, 'utf8')) as object),
        requestFingerprint: 'f'.repeat(64),
      }),
    )
    const shape = ['--cases', casesDir(), '--concurrency', '2', '--results', resultsDir()]
    const open = await run(['sweep', ...shape, '--measurement', hand])
    const between = (
      dollars(open.lines, 'Measured total:') +
      dollars(open.lines, 'In-flight margin:') / 2
    ).toFixed(4)

    const fresh = await run(
      ['sweep', ...shape, '--measurement', hand, '--cap-usd', between, '--confirm-spend'],
      small(),
    )
    const refused = await run(
      ['sweep', ...shape, '--measurement', stale, '--cap-usd', between, '--confirm-spend'],
      small(),
    )

    // Without the check the same cap is a forecast refusal, so the figure does bite here.
    expect(fresh.code).toBe(EXIT_CAP_REACHED)
    expect(refused.code).toBe(EXIT_SMOKE_STOP)
    expect(refused.lines.join('\n')).toContain('another request shape')
    expect(refused.lines.join('\n')).not.toContain('Measured forecast exceeds the cap')
    expect(refused.sent).toHaveLength(0)
  })

  describe('at a cap exactly on the figure, with requests in flight', () => {
    /** One task per case, two in flight, no retries: a case is held while another case's request is out. */
    const SHAPE: EvalConfig = {
      ...CONFIG,
      maxRetries: 0,
      repeats: 1,
      sweepModels: ['model-a'],
      concurrency: 2,
    }
    const CASE_COUNT = FIXTURES.length
    const SLOW_CALL = 2
    const SLOW_MS = 30
    const FAST_MS = 1

    /** Bills a small reply; the second request comes back last, so the third case is held while it is out. */
    function delayed(): EvalClient {
      let calls = 0
      const inner = small()
      return {
        send: async (request) => {
          calls += 1
          const ms = calls === SLOW_CALL ? SLOW_MS : FAST_MS
          await new Promise((resolve) => setTimeout(resolve, ms))
          return inner.send(request)
        },
      }
    }

    /** The forecast in whole micro-dollars: every price here is a whole number of $0.001 per token. */
    async function forecastMicro(shape: readonly string[]): Promise<number> {
      const open = await run(['sweep', ...shape, '--results', resultsDir()], undefined, SHAPE)
      return Math.round(
        (dollars(open.lines, 'Measured total:') + dollars(open.lines, 'In-flight margin:')) * MICRO,
      )
    }

    /** A cap the ledger rounds down to exactly `micro`. */
    function capAt(micro: number): string {
      return ((micro + 0.5) / MICRO).toFixed(7)
    }

    it('the forecast says fits and the sweep sends every turn', async () => {
      const shape = ['--cases', casesDir(), '--measurement', measurementFile()]
      const forecast = await forecastMicro(shape)
      const cap = capAt(forecast)
      const measureCap = capAt(forecast + (await smokeMicro(shape, SHAPE)))

      const measure = await run(
        ['measure', ...shape, '--results', resultsDir(), '--cap-usd', measureCap],
        undefined,
        SHAPE,
      )
      const swept = await run(
        ['sweep', ...shape, '--results', resultsDir(), '--cap-usd', cap, '--confirm-spend'],
        delayed(),
        SHAPE,
      )

      expect(lineOf(measure.lines, 'Sweep fit:')).toMatch(FITS)
      expect(swept.code).toBe(EXIT_OK)
      expect(swept.sent).toHaveLength(CASE_COUNT)
    })

    it('one micro-dollar below, the forecast says it does not fit and nothing is sent', async () => {
      const shape = ['--cases', casesDir(), '--measurement', measurementFile()]
      const forecast = await forecastMicro(shape)
      const cap = capAt(forecast - 1)
      const measureCap = capAt(forecast + (await smokeMicro(shape, SHAPE)) - 1)

      const measure = await run(
        ['measure', ...shape, '--results', resultsDir(), '--cap-usd', measureCap],
        undefined,
        SHAPE,
      )
      const refused = await run(
        ['sweep', ...shape, '--results', resultsDir(), '--cap-usd', cap, '--confirm-spend'],
        delayed(),
        SHAPE,
      )

      expect(lineOf(measure.lines, 'Sweep fit:')).toMatch(DOES_NOT_FIT)
      expect(refused.code).toBe(EXIT_CAP_REACHED)
      expect(refused.sent).toHaveLength(0)
      expect(refused.lines.join('\n')).toContain('Measured forecast exceeds the cap')
    })
  })

  it('a confirmed measure ends on the figure a dry sweep in that directory then prints', async () => {
    const results = resultsDir()
    const argv = ['--cases', casesDir(), '--results', results]

    const measured = await run(['measure', ...argv, '--confirm-spend'], small())
    const sweep = await run(['sweep', ...argv])

    // One verdict only: the one after the measurement, not a preview before it.
    const fits = measured.lines.filter((line) => line.startsWith('Sweep fit:'))
    expect(fits).toHaveLength(1)
    expect(measured.lines.filter((line) => line.startsWith('Sweep forecast for'))).toHaveLength(1)
    const fit = fits[0]
    expect(fit).toContain(`measured total $${dollars(sweep.lines, 'Measured total:').toFixed(4)}`)
    expect(fit).toMatch(FITS)
  })

  it('before any measurement, measure says the sweep figure is the worst case and not a verdict', async () => {
    const dry = await run(['measure', '--cases', casesDir(), '--results', resultsDir()])

    expect(lineOf(dry.lines, 'Worst case total:')).toMatch(/worst case/)
    expect(lineOf(dry.lines, 'Sweep fit:')).toBe(
      'Sweep fit: not measured yet, so there is no verdict: the worst case total above is not what a sweep is refused on.',
    )
    expect(dry.lines.join('\n')).not.toContain('Measured total:')
  })

  it('the refusal names both the measured and the worst case total', async () => {
    const shape = ['sweep', '--cases', casesDir(), '--measurement', measurementFile(), '--results']
    const open = await run([...shape, resultsDir()])

    const refused = await run([...shape, resultsDir(), '--cap-usd', '0.0001'])

    expect(refused.code).toBe(EXIT_CAP_REACHED)
    expect(refused.lines.join('\n')).toContain(
      `Measured forecast exceeds the cap (measured total $${dollars(open.lines, 'Measured total:').toFixed(4)} + $${dollars(open.lines, 'In-flight margin:').toFixed(4)} in-flight margin + $0.0000 spent + $0.0000 held is above $0.0001; worst case total $${dollars(open.lines, 'Worst case total:').toFixed(4)})`,
    )
  })

  describe('smoke is gated on the same measured sweep fit', () => {
    it('refuses with the sweep message and exit code when the measured sweep plus the smoke grading does not fit, sending nothing', async () => {
      const shape = ['--cases', casesDir(), '--measurement', measurementFile()]
      const open = await run(['sweep', ...shape, '--results', resultsDir()])
      const smoke = (await smokeMicro(shape)) / MICRO

      for (const confirm of [[], ['--confirm-spend']]) {
        const refused = await run(
          ['smoke', ...shape, '--results', resultsDir(), '--cap-usd', '0.0001', ...confirm],
          small(),
        )

        expect(refused.code).toBe(EXIT_CAP_REACHED)
        expect(refused.sent).toHaveLength(0)
        expect(refused.lines.join('\n')).toContain(
          `Measured forecast exceeds the cap (measured total $${dollars(open.lines, 'Measured total:').toFixed(4)} + $${dollars(open.lines, 'In-flight margin:').toFixed(4)} in-flight margin + $${smoke.toFixed(4)} smoke grading + $0.0000 spent + $0.0000 held is above $0.0001; worst case total $${dollars(open.lines, 'Worst case total:').toFixed(4)}): nothing is sent. Stop and report the forecasts above; the sweep does not trim cases on its own.`,
        )
      }
    })

    it('goes ahead at the cap the measure verdict calls a fit, and is refused a micro-dollar below it', async () => {
      const shape = ['--cases', casesDir(), '--measurement', measurementFile()]
      const open = await run(['sweep', ...shape, '--results', resultsDir()])
      const smoke = await smokeMicro(shape)
      const figure =
        Math.round(
          (dollars(open.lines, 'Measured total:') + dollars(open.lines, 'In-flight margin:')) *
            MICRO,
        ) + smoke
      const capAt = (micro: number): string => ((micro + 0.5) / MICRO).toFixed(7)

      const fits = await run(
        ['smoke', ...shape, '--results', resultsDir(), '--cap-usd', capAt(figure)],
        small(),
      )
      const below = await run(
        ['smoke', ...shape, '--results', resultsDir(), '--cap-usd', capAt(figure - 1)],
        small(),
      )

      expect(fits.code).toBe(EXIT_OK)
      expect(below.code).toBe(EXIT_CAP_REACHED)
    })

    it('without a measurement says nothing more than a sweep does: the worst case is stated, not refused', async () => {
      const refused = await run([
        'smoke',
        '--cases',
        casesDir(),
        '--results',
        resultsDir(),
        '--cap-usd',
        '0.0001',
      ])

      expect(refused.code).toBe(EXIT_OK)
      expect(refused.lines.join('\n')).not.toContain('Measured forecast exceeds the cap')
    })
  })

  it('scales the figure to --cases-planned and says so', async () => {
    const shape = ['--cases', casesDir(), '--measurement', measurementFile(), '--results']
    const sweep = await run(['sweep', ...shape, resultsDir()])

    const measure = await run(['measure', ...shape, resultsDir(), '--cases-planned', '6'])

    expect(dollars(measure.lines, 'Measured total:')).toBeCloseTo(
      dollars(sweep.lines, 'Measured total:') * 2,
      3,
    )
    expect(measure.lines.join('\n')).toContain('scaled from the 3 case(s) found to 6 planned')
  })
})
