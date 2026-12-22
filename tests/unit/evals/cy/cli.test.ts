// @vitest-environment node
import './no-fsync'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, it, expect } from 'vitest'
import {
  EXIT_CAP_REACHED,
  EXIT_INTERRUPTED,
  EXIT_OK,
  EXIT_REFUSED,
  main,
  type ProcessHooks,
} from '../../../../evals/cy/cli'
import { EVAL_CONFIG, type EvalConfig, type ModelPrice } from '../../../../evals/cy/config'
import type { TokenUsage } from '../../../../evals/cy/ledger'
import { requestPrefixFingerprint, type ModelRequest } from '../../../../evals/cy/request'
import type { EvalClient, ModelResponse } from '../../../../evals/cy/runner'

const EVAL_DIR = path.resolve(__dirname, '../../../../evals/cy')
const KEY = 'test-key-not-real'
const PID = 4242
const MICRO = 1_000_000
const KEY_ENV = 'CY_EVAL_ANTHROPIC_KEY'
const ENV = { [KEY_ENV]: KEY }
/** The names other tooling reads its own credentials from: the harness must never look at them. */
const AMBIENT_ENV = {
  ANTHROPIC_API_KEY: 'ambient-test-key',
  ANTHROPIC_AUTH_TOKEN: 'ambient-test-token',
}
const SPENDING_MODES = ['measure', 'sweep', 'grade'] as const
// Per million tokens. Output carries the whole price, so one turn costs a readable amount and a
// worst case (the input estimate at the dearest input class, plus the output ceiling) is the
// output ceiling plus a rounding crumb: it does not grow with the shipped prompt or tool set.
const PRICE: ModelPrice = {
  verified: '2031-01',
  inputPerMTok: 0.001,
  outputPerMTok: 10_000,
  cacheWritePerMTok: 0.001,
  cacheReadPerMTok: 0.001,
}
/** Roomy for the worst case of any request shape: that worst case is set by the output ceiling alone. */
const CAP_USD = 400
const CONFIG: EvalConfig = {
  ...EVAL_CONFIG,
  capUsd: CAP_USD,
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
// 2 cases x 2 repeats x 2 models.
const SWEEP_TURNS = 8
/** The cases `twoCases` copies. */
const TWO_CASES = 2
/** What `measure` sends, whatever the case set. */
/** The measured turns each sweep model is sent. */
const TURNS_PER_MODEL = 4
/** Four turn requests on each of the two sweep models, and the one grader request. */
const MEASURE_REQUESTS = TURNS_PER_MODEL * CONFIG.sweepModels.length + 1
/** The shipped sweep models: the four turns on each, and the grader. */
const SHIPPED_MEASURE_REQUESTS = TURNS_PER_MODEL * EVAL_CONFIG.sweepModels.length + 1
/** The exit code of a measure STOP, a smoke STOP, or a smoke or sweep refused for one. */
const EXIT_STOP = 3
/** One try and every retry of a request under the shipped config. */
const SHIPPED_ATTEMPTS = 1 + EVAL_CONFIG.maxRetries
/** The case files that ship, counted from the directory: the tests below hold for any number. */
const SHIPPED_FIXTURES = readdirSync(path.join(EVAL_DIR, 'fixtures')).filter((name) =>
  name.endsWith('.json'),
).length
/** The decimals a forecast is compared to: one fewer than printed, for the rounding of three printed sums. */
const FORECAST_SUM_DIGITS = 3
/** Far above the worst case of every plan in this file. */
const ROOMY_CAP_USD = 100_000
const WORST_CASE_ABOVE_CAP = 'Worst case exceeds the cap'
/** A cap no block is ever refused under: a case is held whole, at its worst case, before it is sent. */
const ROOMY = { config: { ...CONFIG, capUsd: ROOMY_CAP_USD } }
// 100 input + 600 cache read + 50 output at the prices above: the 50 output tokens cost $0.50.
const USAGE: TokenUsage = {
  inputTokens: 100,
  outputTokens: 50,
  cacheReadTokens: 600,
  cacheWriteTokens: 0,
}
const TURN_COST = 0.5
/** A sound ledger file: 1 dollar spent and one 2 dollar reservation left open. */
const LEDGER_BODY = {
  version: 2,
  capMicroUsd: 100 * MICRO,
  spentMicroUsd: MICRO,
  open: [{ id: 'r2', model: 'model-a', label: 'left open', worstCaseMicroUsd: 2 * MICRO }],
  entries: [{ id: 'r1', model: 'model-a', label: 'earlier', costMicroUsd: MICRO, basis: 'usage' }],
}
const NO_PROC: ProcessHooks = {
  pid: PID,
  once: () => undefined,
  off: () => undefined,
  exit: () => undefined,
}
const GOOD_GRADE = '{"grounded":5,"responsive":4,"concise":4,"protocol":5,"rationale":"Fine."}'
const YOGA = { title: 'Yoga', date: '2031-03-17', start: '07:00', end: '08:00' }

/** Test-only copies of cases: a change to the shipped fixtures moves nothing pinned here. */
const TEST_CASES = path.resolve(__dirname, 'cases')

function twoCases(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'cy-cli-cases-'))
  for (const name of ['plain-advice-no-tool.json', 'propose-event-weekly.json']) {
    copyFileSync(path.join(TEST_CASES, name), path.join(dir, name))
  }
  return dir
}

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

function isGrader(request: ModelRequest): boolean {
  return request.model === CONFIG.graderModel
}

function turnReply(request: ModelRequest, usage: TokenUsage = USAGE): ModelResponse {
  const proposes = lastWords(request).includes('yoga')
  return {
    text: proposes ? '' : 'Pottery class is at 18:00 on Thursday.',
    toolCalls: proposes ? [{ name: 'proposeEvent', args: YOGA }] : [],
    finishReason: proposes ? 'tool-calls' : 'stop',
    rawFinishReason: undefined,
    usage,
  }
}

/** A reply whose usage the provider did not report. */
function silentReply(request: ModelRequest): ModelResponse {
  return { ...turnReply(request), usage: undefined }
}

function graderReply(text: string): ModelResponse {
  return { text, toolCalls: [], finishReason: 'stop', rawFinishReason: undefined, usage: USAGE }
}

/** A measurement file that sizes nothing and records every model of `config` as verified. */
function verifiedMeasurementFile(file: string, config: EvalConfig = CONFIG): string {
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(
    file,
    JSON.stringify({
      version: 1,
      models: {},
      probe: { failures: [], verified: [...config.sweepModels, config.graderModel] },
    }),
  )
  return file
}

interface Harness {
  readonly sent: ModelRequest[]
  readonly lines: string[]
  readonly keysGiven: string[]
  readonly results: string
  maxInFlight: number
  run(
    args: string[],
    overrides?: { env?: Record<string, string>; config?: EvalConfig; unverified?: boolean },
  ): Promise<number>
  jsonl(file: string): Record<string, unknown>[]
  ledger(): { spentUsd: number; entries: { label: string; model: string }[] }
  /** The handlers the run registered for a stop signal, and the exit codes it asked for. */
  readonly signals: Map<string, () => void>
  readonly exits: number[]
  output(): string
}

function harness(
  reply: (request: ModelRequest, call: number) => ModelResponse = (request) =>
    isGrader(request) ? graderReply(GOOD_GRADE) : turnReply(request),
): Harness {
  const cases = twoCases()
  const results = path.join(mkdtempSync(path.join(tmpdir(), 'cy-cli-results-')), 'out')
  let inFlight = 0
  const h: Harness = {
    sent: [],
    lines: [],
    keysGiven: [],
    results,
    signals: new Map(),
    exits: [],
    maxInFlight: 0,
    run: (args, overrides = {}) => {
      // A paid smoke, sweep or grade needs a verified measurement: unless a test brings its own
      // file (or says `unverified`), this one sizes nothing and records every model as verified.
      const config = overrides.config ?? CONFIG
      const paying = args[0] === 'smoke' || args[0] === 'sweep' || args[0] === 'grade'
      const seeded =
        paying &&
        overrides.unverified !== true &&
        !args.includes('--measurement') &&
        !existsSync(path.join(results, 'measurement.json'))
      const seedFile = seeded
        ? verifiedMeasurementFile(
            path.join(path.dirname(results), 'verified-measurement.json'),
            config,
          )
        : ''
      const client: EvalClient = {
        send: async (request) => {
          const call = h.sent.push(request)
          inFlight += 1
          h.maxInFlight = Math.max(h.maxInFlight, inFlight)
          await Promise.resolve()
          inFlight -= 1
          const response = reply(request, call)
          // A reply names the model that served it unless a test says it named none.
          return 'servedModel' in response ? response : { ...response, servedModel: request.model }
        },
      }
      return main({
        argv: [
          ...args,
          ...(seeded ? ['--measurement', seedFile] : []),
          '--cases',
          cases,
          '--results',
          results,
        ],
        env: overrides.env ?? ENV,
        out: (line) => h.lines.push(line),
        createClient: (apiKey) => {
          h.keysGiven.push(apiKey)
          return client
        },
        config,
        evalDir: EVAL_DIR,
        proc: {
          pid: PID,
          once: (signal, handler) => h.signals.set(signal, handler),
          off: (signal) => h.signals.delete(signal),
          exit: (code) => h.exits.push(code),
        },
      })
    },
    jsonl: (file) =>
      readFileSync(path.join(results, file), 'utf8')
        .split('\n')
        // A line cut short (the resume test writes one) is not a record.
        .filter((line) => line.endsWith('}'))
        .map((line) => JSON.parse(line) as Record<string, unknown>),
    ledger: () => {
      const file = JSON.parse(readFileSync(path.join(results, 'ledger.json'), 'utf8')) as {
        spentMicroUsd: number
        entries: { label: string; model: string }[]
      }
      return { spentUsd: file.spentMicroUsd / MICRO, entries: file.entries }
    },
    output: () => h.lines.join('\n'),
  }
  return h
}

describe('cy-eval: nothing is sent without clearance', () => {
  it('prints the usage for --help and for no mode', async () => {
    const h = harness()
    expect(await h.run(['--help'])).toBe(EXIT_OK)
    expect(h.output()).toContain('just cy-eval <measure|smoke|sweep|grade|probe>')
    expect(await h.run([])).toBe(EXIT_REFUSED)
    expect(h.keysGiven).toEqual([])
  })

  it('refuses an unknown mode and an unknown flag', async () => {
    const h = harness()
    expect(await h.run(['launch'])).toBe(EXIT_REFUSED)
    expect(await h.run(['sweep', '--force'])).toBe(EXIT_REFUSED)
    expect(h.sent).toEqual([])
  })

  it.each(['measure', 'sweep'])(
    'without --confirm-spend, %s is a dry run: the plan, exit 0, no request, no file',
    async (mode) => {
      const h = harness()

      expect(await h.run([mode])).toBe(EXIT_OK)

      expect(h.sent).toEqual([])
      expect(h.keysGiven).toEqual([])
      expect(existsSync(h.results)).toBe(false)
      expect(h.output()).toContain(
        `Planned requests: ${mode === 'measure' ? MEASURE_REQUESTS : SWEEP_TURNS}`,
      )
      expect(h.output()).toContain('Cap: $400.0000')
      expect(h.output()).toMatch(/Worst case: \$\d+\.\d{4}/)
      expect(h.output()).toContain('Dry run')
    },
  )

  it('names the one variable the key is read from in --help, and no ambient one', async () => {
    const h = harness()

    await h.run(['--help'])

    expect(h.output()).toContain(`read from ${KEY_ENV} `)
    expect(h.output()).not.toMatch(/ANTHROPIC_API_KEY|ANTHROPIC_AUTH_TOKEN/)
  })

  it('refuses to start when a model in the run has no price entry', async () => {
    const h = harness()
    const config = { ...CONFIG, prices: { ...CONFIG.prices, 'model-b': null } }

    expect(await h.run(['sweep', '--confirm-spend'], { config })).toBe(EXIT_REFUSED)
    expect(h.output()).toContain('No price entry for: model-b')
    // The dry run needs the price too: there is no worst case without one.
    expect(await h.run(['sweep'], { config })).toBe(EXIT_REFUSED)
    // Measuring estimates the sweep, so it needs the sweep's prices as well.
    expect(await h.run(['measure', '--confirm-spend'], { config })).toBe(EXIT_REFUSED)
    expect(h.sent).toEqual([])
  })

  it('lets --cap-usd lower the configured cap but never raise it', async () => {
    const h = harness()

    expect(await h.run(['sweep', '--confirm-spend', '--cap-usd', '400.01'])).toBe(EXIT_REFUSED)
    expect(h.output()).toContain('may only lower')
    expect(await h.run(['sweep', '--confirm-spend', '--cap-usd', 'lots'])).toBe(EXIT_REFUSED)
    expect(await h.run(['sweep', '--confirm-spend', '--cap-usd', '0'])).toBe(EXIT_REFUSED)
    expect(h.sent).toEqual([])

    expect(await h.run(['sweep', '--cap-usd', '40'])).toBe(EXIT_OK)
    expect(h.output()).toContain('Cap: $40.0000')
  })

  it('defaults to the fixtures and the results directory beside the eval code', async () => {
    const evalDir = mkdtempSync(path.join(tmpdir(), 'cy-cli-eval-'))
    mkdirSync(path.join(evalDir, 'fixtures'))
    copyFileSync(
      path.join(twoCases(), 'plain-advice-no-tool.json'),
      path.join(evalDir, 'fixtures', 'one.json'),
    )
    copyFileSync(path.join(EVAL_DIR, 'rubric.md'), path.join(evalDir, 'rubric.md'))
    const lines: string[] = []

    const code = await main({
      argv: ['sweep'],
      env: {},
      out: (line) => lines.push(line),
      createClient: () => {
        throw new Error('a dry run builds no client')
      },
      config: CONFIG,
      evalDir,
      proc: NO_PROC,
    })

    expect(code).toBe(EXIT_OK)
    expect(lines).toContain(`Cases: 1 from ${path.join(evalDir, 'fixtures')}`)
    expect(lines.join('\n')).toContain(`spent so far in ${path.join(evalDir, 'results')}`)
    expect(existsSync(path.join(evalDir, 'results'))).toBe(false)
  })

  describe('a spending run keeps its results outside the repository', () => {
    const REPO_ROOT = path.resolve(EVAL_DIR, '..', '..')

    async function confirmed(
      mode: (typeof SPENDING_MODES)[number],
      results: readonly string[],
    ): Promise<{ code: number; lines: string[]; clients: number }> {
      const lines: string[] = []
      let clients = 0
      const code = await main({
        argv: [
          mode,
          '--confirm-spend',
          '--measurement',
          verifiedMeasurementFile(
            path.join(mkdtempSync(path.join(tmpdir(), 'cy-cli-m-')), 'm.json'),
          ),
          '--cases',
          twoCases(),
          ...results,
        ],
        env: ENV,
        out: (line) => lines.push(line),
        createClient: () => {
          clients += 1
          throw new Error('no client may be built')
        },
        config: CONFIG,
        evalDir: EVAL_DIR,
        proc: NO_PROC,
      })
      return { code, lines, clients }
    }

    it.each(SPENDING_MODES)(
      '%s refuses the default, a directory in the repository and a link into it',
      async (mode) => {
        const inside = path.join(REPO_ROOT, `cy-results-${mode}-never-created`)
        const link = path.join(mkdtempSync(path.join(tmpdir(), 'cy-cli-link-')), 'link')
        symlinkSync(EVAL_DIR, link)

        for (const results of [[], ['--results', inside], ['--results', path.join(link, 'out')]]) {
          const { code, lines, clients } = await confirmed(mode, results)

          expect(code).toBe(EXIT_REFUSED)
          expect(lines.at(-1)).toMatch(
            /^Refused: --results .* is inside the repository at .*: a spending run keeps its ledger and records outside it/,
          )
          expect(clients).toBe(0)
        }
        expect(existsSync(inside)).toBe(false)
        expect(existsSync(path.join(EVAL_DIR, 'results'))).toBe(false)
        expect(existsSync(path.join(EVAL_DIR, 'out'))).toBe(false)
      },
    )

    it.each(SPENDING_MODES)(
      '%s refuses a directory in any checkout above a nested worktree, links resolved',
      async (mode) => {
        // <main>/.git, and a worktree at <main>/.claude/worktrees/wt with its own .git file.
        const main_ = realpathSync(mkdtempSync(path.join(tmpdir(), 'cy-cli-main-')))
        mkdirSync(path.join(main_, '.git'))
        const worktree = path.join(main_, '.claude', 'worktrees', 'wt')
        const evalDir = path.join(worktree, 'evals', 'cy')
        mkdirSync(evalDir, { recursive: true })
        copyFileSync(path.join(EVAL_DIR, 'rubric.md'), path.join(evalDir, 'rubric.md'))
        writeFileSync(path.join(worktree, '.git'), `gitdir: ${main_}/.git/worktrees/wt\n`)
        const link = path.join(mkdtempSync(path.join(tmpdir(), 'cy-cli-link-')), 'link')
        symlinkSync(main_, link)

        for (const results of [path.join(main_, 'cy-out'), path.join(link, 'cy-out')]) {
          const lines: string[] = []
          let clients = 0
          const code = await main({
            argv: [mode, '--confirm-spend', '--cases', twoCases(), '--results', results],
            env: ENV,
            out: (line) => lines.push(line),
            createClient: () => {
              clients += 1
              throw new Error('no client may be built')
            },
            config: CONFIG,
            evalDir,
            proc: NO_PROC,
          })

          expect(code).toBe(EXIT_REFUSED)
          expect(lines.at(-1)).toBe(
            `Refused: --results ${results} is inside the repository at ${main_}: a spending run keeps its ledger and records outside it. Name a directory outside the repository with --results.`,
          )
          expect(clients).toBe(0)
          expect(existsSync(results)).toBe(false)
        }
      },
    )

    it.each(SPENDING_MODES)(
      '%s refuses a directory in or at any checkout above the results target, links resolved',
      async (mode) => {
        // A checkout unrelated to this one: a sibling, not above evals/cy.
        const sibling = realpathSync(mkdtempSync(path.join(tmpdir(), 'cy-cli-sibling-')))
        mkdirSync(path.join(sibling, '.git'))
        // A results directory that is itself a linked worktree (a `.git` file).
        const worktree = realpathSync(mkdtempSync(path.join(tmpdir(), 'cy-cli-self-')))
        writeFileSync(path.join(worktree, '.git'), 'gitdir: /not/a/real/path\n')
        const link = path.join(mkdtempSync(path.join(tmpdir(), 'cy-cli-link-')), 'link')
        symlinkSync(sibling, link)

        for (const [results, root] of [
          [path.join(sibling, 'a', 'b', 'cy-out'), sibling],
          [path.join(link, 'cy-out'), sibling],
          [worktree, worktree],
        ] as const) {
          const { code, lines, clients } = await confirmed(mode, ['--results', results])

          expect(code).toBe(EXIT_REFUSED)
          expect(lines.at(-1)).toBe(
            `Refused: --results ${results} is inside the repository at ${root}: a spending run keeps its ledger and records outside it. Name a directory outside the repository with --results.`,
          )
          expect(clients).toBe(0)
        }
        expect(existsSync(path.join(sibling, 'a'))).toBe(false)
        expect(existsSync(path.join(sibling, 'cy-out'))).toBe(false)
      },
    )

    it('a spending run may write under a home directory that holds no checkout', async () => {
      const home = realpathSync(mkdtempSync(path.join(tmpdir(), 'cy-cli-home-')))
      const results = path.join(home, 'cy-eval-results', 'run-1')

      const { lines, clients } = await confirmed('sweep', ['--results', results])

      expect(lines.join('\n')).not.toMatch(/is inside the repository/)
      expect(clients).toBe(1)
    })

    it('a dry run may still read a directory in the repository', async () => {
      const lines: string[] = []

      const code = await main({
        argv: ['sweep', '--cases', twoCases(), '--results', path.join(REPO_ROOT, 'cy-dry-never')],
        env: {},
        out: (line) => lines.push(line),
        createClient: () => {
          throw new Error('a dry run builds no client')
        },
        config: CONFIG,
        evalDir: EVAL_DIR,
        proc: NO_PROC,
      })

      expect(code).toBe(EXIT_OK)
      expect(lines.at(-1)).toMatch(/^Dry run: /)
    })
  })

  it('with a config whose prices are unfilled refuses and creates nothing', async () => {
    const results = path.join(mkdtempSync(path.join(tmpdir(), 'cy-cli-results-')), 'out')
    const lines: string[] = []
    let clients = 0
    const unpriced: EvalConfig = {
      ...EVAL_CONFIG,
      prices: Object.fromEntries(EVAL_CONFIG.sweepModels.map((model) => [model, null])),
    }

    const code = await main({
      argv: ['sweep', '--confirm-spend', '--results', results],
      env: ENV,
      out: (line) => lines.push(line),
      createClient: () => {
        clients += 1
        throw new Error('no client may be built')
      },
      config: unpriced,
      evalDir: EVAL_DIR,
      proc: NO_PROC,
    })

    expect(code).toBe(EXIT_REFUSED)
    expect(lines.at(-1)).toMatch(/^Refused: No price entry for: /)
    expect(clients).toBe(0)
    expect(existsSync(results)).toBe(false)
  })

  describe('with the shipped config', () => {
    /** A dry run under the shipped config: no `config` is handed in, so the real prices and shape are used. */
    async function shippedDry(argv: readonly string[]): Promise<readonly string[]> {
      const results = path.join(mkdtempSync(path.join(tmpdir(), 'cy-cli-results-')), 'out')
      const lines: string[] = []

      const code = await main({
        argv: [...argv, '--results', results],
        env: {},
        out: (line) => lines.push(line),
        createClient: () => {
          throw new Error('a dry run builds no client')
        },
        evalDir: EVAL_DIR,
        proc: NO_PROC,
      })

      expect(code).toBe(EXIT_OK)
      expect(lines.at(-1)).toMatch(/^Dry run: nothing was sent and nothing was written\./)
      expect(existsSync(results)).toBe(false)
      return lines
    }

    /** The dollars on the one line starting with `label`. */
    function forecast(lines: readonly string[], label: string): number {
      const found = lines.filter((line) => line.startsWith(label))
      expect(found).toHaveLength(1)
      return Number(/\$(\d+\.\d{4})/.exec(found[0]!)![1])
    }

    // Two fixed cases, so neither the plan nor its price moves with the fixtures that ship.
    it('a dry measure of a fixed case set is priced', async () => {
      const lines = await shippedDry(['measure', '--cases', twoCases()])

      expect(lines).toContain(
        `Planned requests: ${SHIPPED_MEASURE_REQUESTS} (at most ${SHIPPED_MEASURE_REQUESTS * SHIPPED_ATTEMPTS} with retries)`,
      )
      expect(forecast(lines, 'Worst case: $')).toBeGreaterThan(0)
    })

    it('a dry sweep of a fixed case set prints every forecast line, and they add up', async () => {
      const lines = await shippedDry(['sweep', '--cases', twoCases()])

      const turns = TWO_CASES * EVAL_CONFIG.sweepModels.length * EVAL_CONFIG.repeats
      expect(lines).toContain(
        `Planned requests: ${turns} (at most ${turns * SHIPPED_ATTEMPTS} with retries)`,
      )
      const worst = forecast(lines, 'Worst case: $')
      const reserve = forecast(lines, 'Grading reserve:')
      expect(worst).toBeGreaterThan(0)
      expect(reserve).toBeGreaterThan(0)
      expect(forecast(lines, 'Worst case total:')).toBeCloseTo(worst + reserve, FORECAST_SUM_DIGITS)
    })

    // However many fixtures ship, and whether or not their worst case fits the cap:
    // a worst case above the cap is said, never refused.
    it.each(['measure', 'sweep'])('a dry %s of the shipped fixtures is priced', async (mode) => {
      const lines = await shippedDry([mode])

      expect(lines).toContain(`Cases: ${SHIPPED_FIXTURES} from ${path.join(EVAL_DIR, 'fixtures')}`)
      expect(forecast(lines, 'Worst case: $')).toBeGreaterThan(0)
    })
  })

  it('reports a failure that is not an Error object as a refusal, with the key redacted', async () => {
    const h = harness()
    const lines: string[] = []

    const code = await main({
      argv: [
        'sweep',
        '--confirm-spend',
        '--measurement',
        verifiedMeasurementFile(path.join(path.dirname(h.results), 'verified-measurement.json')),
        '--cases',
        twoCases(),
        '--results',
        h.results,
      ],
      env: ENV,
      out: (line) => lines.push(line),
      createClient: () => {
        throw `no client for ${KEY}`
      },
      config: CONFIG,
      evalDir: EVAL_DIR,
      proc: NO_PROC,
    })

    expect(code).toBe(EXIT_REFUSED)
    expect(lines.at(-1)).toBe('Refused: no client for [redacted]')
    // The run that failed to start still released its lock.
    expect(existsSync(path.join(h.results, 'ledger.json.lock'))).toBe(false)
  })

  it('refuses a repeat or concurrency value the config would not accept', async () => {
    const h = harness()
    expect(await h.run(['sweep', '--repeats', '0'])).toBe(EXIT_REFUSED)
    expect(await h.run(['sweep', '--concurrency', '99'])).toBe(EXIT_REFUSED)
    expect(await h.run(['sweep', '--models', ' , '])).toBe(EXIT_REFUSED)
  })
})

describe('cy-eval measure', () => {
  it('sends the same 4 turns on every sweep model, one at a time, then one grader request', async () => {
    // The first request on each model writes the prefix to the cache; the rest read it.
    const h = harness((request, call) =>
      turnReply(
        request,
        (call - 1) % TURNS_PER_MODEL === 0 && !isGrader(request)
          ? { ...USAGE, cacheReadTokens: 0, cacheWriteTokens: 600 }
          : USAGE,
      ),
    )

    expect(await h.run(['measure', '--confirm-spend'])).toBe(EXIT_OK)

    expect(h.keysGiven).toEqual([KEY])
    expect(h.sent.filter((request) => !isGrader(request))).toHaveLength(8)
    expect(h.sent.filter(isGrader)).toHaveLength(1)
    expect(h.maxInFlight).toBe(1)
    expect(h.sent.map((request) => request.model)).toEqual([
      'model-a',
      'model-a',
      'model-a',
      'model-a',
      'model-b',
      'model-b',
      'model-b',
      'model-b',
      'grader',
    ])
    // Each model is sent the same four cases, in order.
    const lines = h.jsonl('measure.jsonl')
    expect(lines.slice(0, 4).map((line) => line.caseId)).toEqual(
      lines.slice(4, 8).map((line) => line.caseId),
    )
    expect(lines.slice(4, 8).map((line) => line.key)).toEqual([
      'measure:model-b:1',
      'measure:model-b:2',
      'measure:model-b:3',
      'measure:model-b:4',
    ])
    expect(
      new Set(h.sent.slice(0, 4).map((request) => JSON.stringify(request.instructions[0]))).size,
    ).toBe(1)
    expect(h.output()).toContain(
      'Request 1 (model-a): input 100, cache write 600, cache read 0, output 50',
    )
    expect(h.output()).toContain(
      'Request 8 (model-b): input 100, cache write 0, cache read 600, output 50',
    )
    expect(h.output()).toContain(
      'Prefix cached on model-a (minimum cacheable prefix: not recorded): yes (a request after the first read from the cache)',
    )
    expect(h.output()).toContain(
      'Prefix cached on model-b (minimum cacheable prefix: not recorded): yes (a request after the first read from the cache)',
    )
    // Mean measured turn: 50 output tokens at $0.01 each, from each model's own turns.
    expect(h.output()).toContain('model-a: 4 turns x $0.5000 = $2.0000')
    expect(h.output()).toContain('model-b: 4 turns x $0.5000 = $2.0000')
    expect(lines).toHaveLength(MEASURE_REQUESTS)
    expect(h.ledger().entries).toHaveLength(MEASURE_REQUESTS)
    // Every model's own requests are in the measurement file.
    const written = JSON.parse(readFileSync(path.join(h.results, 'measurement.json'), 'utf8')) as {
      models: Record<string, { requests: unknown[] }>
    }
    expect(Object.keys(written.models)).toEqual(['model-a', 'model-b'])
    expect(written.models['model-b']!.requests).toHaveLength(TURNS_PER_MODEL)
  })

  it("prices each model from its own turns, not from another model's", async () => {
    const h = harness((request) =>
      turnReply(request, request.model === 'model-b' ? { ...USAGE, outputTokens: 10 } : USAGE),
    )

    expect(await h.run(['measure', '--confirm-spend'])).toBe(EXIT_OK)

    // 50 output tokens cost 0.50; with 10 output: 0.10.
    expect(h.output()).toContain('model-a: 4 turns x $0.5000 = $2.0000')
    expect(h.output()).toContain('model-b: 4 turns x $0.1000 = $0.4000')
  })

  it('allows a second measure in the same results directory, keeping what was spent', async () => {
    const h = harness()
    expect(await h.run(['measure', '--confirm-spend'])).toBe(EXIT_OK)
    const spent = h.ledger().spentUsd

    expect(await h.run(['measure', '--confirm-spend'])).toBe(EXIT_OK)

    expect(h.ledger().spentUsd).toBeCloseTo(2 * spent, 6)
    expect(h.ledger().entries).toHaveLength(2 * MEASURE_REQUESTS)
    expect(h.jsonl('measure.jsonl')).toHaveLength(2 * MEASURE_REQUESTS)
  })

  it('labels which part of the estimate is measured and which is a worst-case ceiling', async () => {
    const h = harness()

    expect(await h.run(['measure', '--confirm-spend'])).toBe(EXIT_OK)

    // 8 turns at the measured $0.50.
    expect(h.output()).toContain('  measured (model turns, from the usage above): $4.0000')
    const grading = h
      .output()
      .match(
        /^ {2}grading by grader: 8 call\(s\) x \$\d+\.\d{4} \(the measured grader call\) = \$(\d+\.\d{4})$/m,
      )
    expect(grading).not.toBeNull()
    const ceiling = Number(grading![1])
    expect(ceiling).toBeGreaterThan(0)
    const total = h
      .output()
      .match(
        /^Expected spend: \$(\d+\.\d{4}) \(measured: the mean measured usage, every request sent once; /m,
      )
    expect(total).not.toBeNull()
    expect(Number(total![1])).toBeCloseTo(4 + ceiling, 3)
    expect(h.output()).toContain('  measured (model turns, from the usage above): $4.0000')
    expect(h.output()).toMatch(
      /^Sweep fit: measured total \$\d+\.\d{4} \+ \$\d+\.\d{4} in-flight margin \+ \$\d+\.\d{4} smoke grading \+ \$\d+\.\d{4} spent \+ \$0\.0000 held against the cap of \$400\.0000: fits \(assumes every bill at or under its plan; a provider failure is charged its full worst case and can stop a case early, never past the cap\)$/m,
    )
  })

  it('says so when the prefix did not cache or no usage came back', async () => {
    const cold = harness((request) => turnReply(request, { ...USAGE, cacheReadTokens: 0 }))
    const config = { ...CONFIG, minCacheablePrefixTokens: { 'model-a': 512 } }
    expect(await cold.run(['measure', '--confirm-spend'], { config })).toBe(EXIT_OK)
    expect(cold.output()).toContain(
      'Prefix cached on model-a (minimum cacheable prefix: 512 tokens): no (no request after the first read from the cache)',
    )

    const silent = harness(silentReply)
    expect(await silent.run(['measure', '--confirm-spend'])).toBe(EXIT_OK)
    expect(silent.output()).toContain('Request 1 (model-a): no usage reported')
    expect(silent.output()).toContain('No usage was reported, so there is no estimate.')
  })

  it('prints a cache class the provider left out as zero', async () => {
    const h = harness((request) =>
      turnReply(request, {
        inputTokens: 100,
        outputTokens: 50,
        cacheReadTokens: undefined,
        cacheWriteTokens: undefined,
      }),
    )

    expect(await h.run(['measure', '--confirm-spend'])).toBe(EXIT_OK)

    expect(h.output()).toContain(
      'Request 1 (model-a): input 100, cache write 0, cache read 0, output 50',
    )
    expect(h.output()).toMatch(/^Prefix cached on model-a \(.*\): no /m)
  })

  it('says when the estimated sweep does not fit under the cap', async () => {
    const h = harness()

    expect(await h.run(['measure', '--confirm-spend', '--repeats', '500'])).toBe(EXIT_OK)

    // 1000 turns per model at $0.50 is far past the cap on its own (each turn's input side rounds up to a micro-dollar).
    expect(h.output()).toContain('model-a: 1000 turns x $0.5000 = $500.0010')
    expect(h.output()).toMatch(
      /^Sweep fit: measured total \$\d+\.\d{4} .* against the cap of \$400\.0000: does NOT fit$/m,
    )
  })
})

describe('cy-eval sweep', () => {
  it('appends one record per turn and spends through the ledger', async () => {
    const h = harness()

    expect(await h.run(['sweep', '--confirm-spend'])).toBe(EXIT_OK)

    const turns = h.jsonl('turns.jsonl')
    expect(turns).toHaveLength(SWEEP_TURNS)
    expect(new Set(turns.map((turn) => turn.key)).size).toBe(SWEEP_TURNS)
    expect(turns.find((turn) => turn.key === 'turn:model-b:propose-event-weekly:2')).toEqual({
      key: 'turn:model-b:propose-event-weekly:2',
      model: 'model-b',
      caseId: 'propose-event-weekly',
      repeat: 2,
      attempts: 1,
      latencyMs: expect.any(Number),
      text: '',
      toolCalls: [{ name: 'proposeEvent', args: YOGA, valid: true }],
      finishReason: 'tool-calls',
      outcome: 'answered',
      usage: USAGE,
      servedModel: 'model-b',
    })
    expect(h.maxInFlight).toBeLessThanOrEqual(CONFIG.concurrency)
    expect(h.ledger().spentUsd).toBeCloseTo(SWEEP_TURNS * TURN_COST)
  })

  it('marks arguments that fail the tool schema', async () => {
    const h = harness((request) => ({
      ...turnReply(request),
      toolCalls: [{ name: 'proposeEvent', args: { title: 'Yoga' } }],
    }))
    await h.run(['sweep', '--confirm-spend', '--models', 'model-a', '--repeats', '1'])
    expect(h.jsonl('turns.jsonl')[0]!.toolCalls).toEqual([
      { name: 'proposeEvent', args: { title: 'Yoga' }, valid: false },
    ])
  })

  it('on resume sends only the turns not yet recorded and counts the earlier spend', async () => {
    const h = harness()
    await h.run(['sweep', '--confirm-spend'])
    const file = path.join(h.results, 'turns.jsonl')
    const kept = readFileSync(file, 'utf8').split('\n').filter(Boolean)
    const dropped = kept.splice(2, 3).map((line) => (JSON.parse(line) as { key: string }).key)
    // A line cut short by a crash is ignored: its turn is simply sent again.
    // So is a whole line that is not a turn record, even one that claims a finish.
    writeFileSync(
      file,
      `${kept.join('\n')}\n{"key":"${dropped[0]}","finishReason":"stop"}\n{"key":"turn:model-a:plain-adv`,
    )
    h.sent.length = 0

    expect(await h.run(['sweep', '--confirm-spend'])).toBe(EXIT_OK)

    expect(h.sent).toHaveLength(dropped.length)
    const turns = h.jsonl('turns.jsonl').slice(-dropped.length)
    expect(turns.map((turn) => turn.key).sort()).toEqual([...dropped].sort())
    expect(h.ledger().entries).toHaveLength(SWEEP_TURNS + dropped.length)
    expect(h.ledger().spentUsd).toBeCloseTo((SWEEP_TURNS + dropped.length) * TURN_COST)

    h.sent.length = 0
    expect(await h.run(['sweep', '--confirm-spend'])).toBe(EXIT_OK)
    expect(h.sent).toEqual([])
  })

  it('stops at the cap with partial results, exits non-zero and stays under the cap', async () => {
    // No usage comes back, so every request is charged its full reservation.
    const h = harness(silentReply)
    // Room for one whole case with its grading reserve, not for the second.
    await h.run(['sweep'], ROOMY)
    const total = Number(
      /\$([\d.]+)/.exec(h.lines.find((line) => line.startsWith('Worst case total:'))!)![1],
    )
    const tight = { config: { ...CONFIG, capUsd: total * 0.75 } }
    h.lines.length = 0

    expect(await h.run(['sweep', '--confirm-spend', '--concurrency', '1'], tight)).toBe(
      EXIT_CAP_REACHED,
    )

    const recorded = h.jsonl('turns.jsonl').length
    expect(recorded).toBeGreaterThan(0)
    expect(recorded).toBeLessThan(SWEEP_TURNS)
    expect(h.sent).toHaveLength(recorded)
    expect(h.ledger().spentUsd).toBeGreaterThan(0)
    expect(h.ledger().spentUsd).toBeLessThanOrEqual(total * 0.75)
    expect(h.output()).toContain('Spend cap reached')
    expect(h.output()).toContain(`${SWEEP_TURNS - recorded} request(s) not sent`)

    // A resume under the same cap sends nothing more.
    expect(await h.run(['sweep', '--confirm-spend', '--concurrency', '1'], tight)).toBe(
      EXIT_CAP_REACHED,
    )
    expect(h.sent).toHaveLength(recorded)
    expect(h.jsonl('turns.jsonl')).toHaveLength(recorded)
  })

  it('says on a dry run that a worst case above the cap stops the run at the cap', async () => {
    const h = harness()

    expect(await h.run(['sweep', '--cap-usd', '5'])).toBe(EXIT_OK)

    expect(h.sent).toEqual([])
    expect(existsSync(h.results)).toBe(false)
    const worstCase = h.lines.find((line) => line.startsWith('Worst case: $'))
    expect(worstCase).toBeDefined()
    expect(Number(/^Worst case: \$([\d.]+)/.exec(worstCase!)![1])).toBeGreaterThan(5)
    const warning = h.lines.find((line) => line.startsWith(WORST_CASE_ABOVE_CAP))
    expect(warning).toContain('$5.0000')
    expect(warning).toContain('the run stops at the cap, possibly before every request is sent')
    // The grading reserve and the total stand between the two.
    expect(h.lines.indexOf(warning!)).toBe(h.lines.indexOf(worstCase!) + 3)
    expect(h.output()).toContain('Dry run')
  })

  it('counts what the directory already spent when it compares the worst case with the cap', async () => {
    const roomy = { ...CONFIG, capUsd: ROOMY_CAP_USD }
    const fresh = harness()
    expect(await fresh.run(['sweep'], { config: roomy })).toBe(EXIT_OK)
    expect(fresh.output()).not.toContain(WORST_CASE_ABOVE_CAP)

    // The same plan and cap, with all but one dollar of the cap already spent here.
    const spent = harness()
    const spentMicroUsd = (ROOMY_CAP_USD - 1) * MICRO
    mkdirSync(spent.results, { recursive: true })
    writeFileSync(
      path.join(spent.results, 'ledger.json'),
      JSON.stringify({
        ...LEDGER_BODY,
        capMicroUsd: ROOMY_CAP_USD * MICRO,
        spentMicroUsd,
        open: [],
        entries: [{ ...LEDGER_BODY.entries[0], costMicroUsd: spentMicroUsd }],
      }),
    )
    expect(await spent.run(['sweep'], { config: roomy })).toBe(EXIT_OK)
    expect(spent.output()).toContain(WORST_CASE_ABOVE_CAP)
  })

  it('starts a confirmed run whose worst case is above the cap and stops it at the cap', async () => {
    // No usage comes back, so every request is charged its full reservation.
    const h = harness(silentReply)
    // Room for one whole case with its grading reserve, not for the second.
    await h.run(['sweep'], ROOMY)
    const total = Number(
      /\$([\d.]+)/.exec(h.lines.find((line) => line.startsWith('Worst case total:'))!)![1],
    )
    const tight = { config: { ...CONFIG, capUsd: total * 0.75 } }
    h.lines.length = 0

    expect(await h.run(['sweep', '--confirm-spend', '--concurrency', '1'], tight)).toBe(
      EXIT_CAP_REACHED,
    )

    expect(h.output()).toContain(WORST_CASE_ABOVE_CAP)
    expect(h.output()).not.toContain('Refused')
    // Not refused outright: requests went out, each one reserved first, until one no longer fit.
    expect(h.sent.length).toBeGreaterThan(0)
    expect(h.sent.length).toBeLessThan(SWEEP_TURNS)
    expect(h.jsonl('turns.jsonl')).toHaveLength(h.sent.length)
    expect(h.ledger().spentUsd).toBeLessThanOrEqual(total * 0.75)
    expect(h.output()).toContain(`Spend cap reached: ${SWEEP_TURNS - h.sent.length} request(s)`)
  })

  it('records a failed turn, retries it on resume, and never writes the key', async () => {
    // Two failures in a row, under the circuit breaker's three: the run goes on.
    let failing = true
    const h = harness((request) => {
      const reply = turnReply(request)
      if (failing && request.model === 'model-b' && reply.toolCalls.length === 0) {
        throw new Error(`401 for key ${KEY}`)
      }
      return reply
    })

    expect(await h.run(['sweep', '--confirm-spend'], ROOMY)).toBe(EXIT_OK)

    const failed = h.jsonl('turns.jsonl').filter((turn) => turn.error !== undefined)
    expect(failed).toHaveLength(2)
    expect(failed[0]!.error).toBe('401 for key [redacted]')
    expect(readFileSync(path.join(h.results, 'turns.jsonl'), 'utf8')).not.toContain(KEY)
    expect(readFileSync(path.join(h.results, 'ledger.json'), 'utf8')).not.toContain(KEY)
    expect(h.output()).not.toContain(KEY)
    expect(h.output()).toContain('Sweep: 6 turn(s) recorded, 2 failed.')

    failing = false
    h.sent.length = 0
    expect(await h.run(['sweep', '--confirm-spend'], ROOMY)).toBe(EXIT_OK)
    expect(h.sent).toHaveLength(2)
    expect(new Set(h.sent.map((request) => request.model))).toEqual(new Set(['model-b']))
  })
})

describe('cy-eval: consecutive failures stop the run', () => {
  it('stops a sweep whose every request fails after 3, exits 1 and says so', async () => {
    const h = harness(() => {
      throw new Error(`404 model not found (key ${KEY})`)
    })

    expect(await h.run(['sweep', '--confirm-spend', '--concurrency', '1'])).toBe(EXIT_REFUSED)

    expect(h.sent).toHaveLength(3)
    const turns = h.jsonl('turns.jsonl')
    expect(turns).toHaveLength(3)
    expect(turns.every((turn) => turn.error === '404 model not found (key [redacted])')).toBe(true)
    expect(h.output()).toContain('Sweep: 0 turn(s) recorded, 3 failed.')
    expect(h.output()).toContain(
      `Stopped after 3 consecutive failures (last: 404 model not found (key [redacted])): ${SWEEP_TURNS - 3} request(s) not sent.`,
    )
    expect(h.output()).not.toContain('Spend cap reached')
    expect(h.output()).not.toContain(KEY)
    // Three full reservations, nowhere near what 8 failing turns would have reserved.
    expect(h.ledger().entries).toHaveLength(3)
    expect(h.ledger().spentUsd).toBeLessThan(CONFIG.capUsd)
  })

  it('stops measure and grade the same way', async () => {
    const down = harness(() => {
      throw new Error('503')
    })
    expect(await down.run(['measure', '--confirm-spend'])).toBe(EXIT_REFUSED)
    expect(down.sent).toHaveLength(3)
    expect(down.output()).toContain('Stopped after 3 consecutive failures (last: 503): 6 request')

    const h = harness((request) => {
      if (isGrader(request)) throw new Error('grader gone')
      return turnReply(request)
    })
    await h.run(['sweep', '--confirm-spend'])
    h.sent.length = 0
    expect(await h.run(['grade', '--confirm-spend', '--concurrency', '1'])).toBe(EXIT_REFUSED)
    expect(h.sent).toHaveLength(3)
    expect(h.output()).toContain('Rubric grades: 0 graded, 0 unparseable, 3 failed')
    expect(h.output()).toContain('Stopped after 3 consecutive failures (last: grader gone)')
  })
})

describe('cy-eval grade', () => {
  it('refuses when no turn is recorded or a turn names an unknown case', async () => {
    const h = harness()
    expect(await h.run(['grade'])).toBe(EXIT_REFUSED)
    expect(h.output()).toContain('run sweep first')

    await h.run(['sweep', '--confirm-spend', '--models', 'model-a', '--repeats', '1'])
    const file = path.join(h.results, 'turns.jsonl')
    writeFileSync(file, readFileSync(file, 'utf8').replace('"caseId":"plain-', '"caseId":"gone-'))
    expect(await h.run(['grade'])).toBe(EXIT_REFUSED)
    expect(h.output()).toContain('gone-advice-no-tool')
  })

  it('checks a recorded turn that has neither text nor tool calls as an empty reply', async () => {
    const h = harness()
    mkdirSync(h.results, { recursive: true })
    const key = 'turn:model-a:plain-advice-no-tool:1'
    writeFileSync(
      path.join(h.results, 'turns.jsonl'),
      `${JSON.stringify({ key, model: 'model-a', caseId: 'plain-advice-no-tool', repeat: 1, finishReason: 'stop' })}\n`,
    )
    writeFileSync(path.join(h.results, 'ledger.json'), JSON.stringify(LEDGER_BODY))

    const shape = ['--models', 'model-a', '--repeats', '1']
    expect(await h.run(['grade', '--confirm-spend', ...shape])).toBe(EXIT_OK)

    expect(h.output()).toContain('Deterministic checks: 0 of 1 turns pass')
    const [line] = h.jsonl('checks.jsonl')
    expect(line).toMatchObject({ key, turnModel: 'model-a', pass: false, refused: false })
    expect(h.output()).toContain('Planned requests: 1')
  })

  it('runs the deterministic checks with no model, then plans the rubric calls', async () => {
    const h = harness()
    await h.run(['sweep', '--confirm-spend'])
    h.sent.length = 0

    const before = readdirSync(h.results).sort()

    expect(await h.run(['grade'])).toBe(EXIT_OK)

    // A dry grade runs the checks and prints their result, but writes no file.
    expect(h.sent).toEqual([])
    expect(h.output()).toContain(
      `Deterministic checks: ${SWEEP_TURNS} of ${SWEEP_TURNS} turns pass (dry run: checks.jsonl not written)`,
    )
    expect(h.output()).toContain(`Planned requests: ${SWEEP_TURNS}`)
    expect(readdirSync(h.results).sort()).toEqual(before)

    expect(await h.run(['grade', '--confirm-spend'])).toBe(EXIT_OK)

    const checks = h.jsonl('checks.jsonl')
    expect(checks).toHaveLength(SWEEP_TURNS)
    expect(checks.every((line) => line.pass === true)).toBe(true)
    expect(h.output()).toContain(
      `Deterministic checks: ${SWEEP_TURNS} of ${SWEEP_TURNS} turns pass (checks.jsonl)`,
    )
  })

  it('grades through the same ledger and records an unparseable grade as unparseable', async () => {
    const h = harness((request, call) =>
      isGrader(request)
        ? graderReply(call % 2 === 0 ? 'I would say four out of five.' : GOOD_GRADE)
        : turnReply(request),
    )
    await h.run(['sweep', '--confirm-spend'])
    h.sent.length = 0

    expect(await h.run(['grade', '--confirm-spend'])).toBe(EXIT_OK)

    expect(h.sent).toHaveLength(SWEEP_TURNS)
    expect(h.sent.every(isGrader)).toBe(true)
    // The grader is never told which model wrote the reply.
    expect(JSON.stringify(h.sent)).not.toMatch(/model-a|model-b/)
    const grades = h.jsonl('grades.jsonl')
    expect(grades).toHaveLength(SWEEP_TURNS)
    const unparseable = grades.filter((grade) => grade.status === 'unparseable')
    expect(unparseable).toHaveLength(SWEEP_TURNS / 2)
    expect(unparseable[0]).toMatchObject({ raw: 'I would say four out of five.', usage: USAGE })
    expect(unparseable[0]).not.toHaveProperty('grade')
    expect(grades.find((grade) => grade.status === 'graded')).toMatchObject({
      graderModel: 'grader',
      grade: { grounded: 5, responsive: 4, concise: 4, protocol: 5, rationale: 'Fine.' },
    })
    expect(h.output()).toContain('Rubric grades: 4 graded, 4 unparseable, 0 failed')
    const labels = h.ledger().entries.map((entry) => entry.label.split(':')[0])
    expect(labels.filter((label) => label === 'turn')).toHaveLength(SWEEP_TURNS)
    expect(labels.filter((label) => label === 'grade')).toHaveLength(SWEEP_TURNS)
    expect(h.ledger().spentUsd).toBeCloseTo(2 * SWEEP_TURNS * TURN_COST)

    // A second grade run has nothing left to send.
    h.sent.length = 0
    expect(await h.run(['grade', '--confirm-spend'])).toBe(EXIT_OK)
    expect(h.sent).toEqual([])
  })

  it('records the stop reason on every grade, and a grade cut short or refused as unparseable', async () => {
    const CUT = '{"grounded":5,"responsive":4,"conc'
    const stops = [
      { text: GOOD_GRADE, finishReason: 'stop', rawFinishReason: 'end_turn' },
      { text: CUT, finishReason: 'length', rawFinishReason: 'max_tokens' },
      { text: GOOD_GRADE, finishReason: 'content-filter', rawFinishReason: 'refusal' },
    ]
    let graded = 0
    const h = harness((request) =>
      isGrader(request)
        ? { ...graderReply(''), ...stops[graded++ % stops.length]! }
        : turnReply(request),
    )
    await h.run(['sweep', '--confirm-spend', '--repeats', '1'])
    h.sent.length = 0

    expect(await h.run(['grade', '--confirm-spend', '--repeats', '1'])).toBe(EXIT_OK)

    const grades = h.jsonl('grades.jsonl')
    expect(grades).toHaveLength(4)
    for (const grade of grades) {
      const stop = stops.find((s) => s.rawFinishReason === grade.rawFinishReason)!
      expect(grade).toMatchObject({ finishReason: stop.finishReason })
      expect(grade.status).toBe(stop.finishReason === 'stop' ? 'graded' : 'unparseable')
      if (grade.status === 'unparseable') expect(grade).toMatchObject({ raw: stop.text })
    }
    expect(new Set(grades.map((grade) => grade.rawFinishReason))).toEqual(
      new Set(['end_turn', 'max_tokens', 'refusal']),
    )

    // A record written before the stop reason was recorded still loads: nothing is sent again.
    const file = path.join(h.results, 'grades.jsonl')
    const old = grades.map((line) =>
      Object.fromEntries(Object.entries(line).filter(([key]) => !/finishReason/i.test(key))),
    )
    writeFileSync(file, `${old.map((line) => JSON.stringify(line)).join('\n')}\n`)
    h.sent.length = 0
    expect(await h.run(['grade', '--confirm-spend', '--repeats', '1'])).toBe(EXIT_OK)
    expect(h.sent).toEqual([])
  })

  it('skips refused turns and records a failed grader call for a retry', async () => {
    let graderDown = true
    const h = harness((request) => {
      if (isGrader(request)) {
        if (graderDown) throw new Error('grader unavailable')
        return graderReply(GOOD_GRADE)
      }
      const reply = turnReply(request)
      return reply.toolCalls.length > 0
        ? reply
        : { ...reply, text: '', finishReason: 'content-filter' }
    })
    await h.run(['sweep', '--confirm-spend', '--repeats', '1'])
    h.sent.length = 0

    expect(await h.run(['grade', '--confirm-spend', '--repeats', '1'])).toBe(EXIT_OK)

    // One repeat: 4 turns, of which the 2 plain-advice ones were refused.
    expect(h.jsonl('checks.jsonl')).toHaveLength(4)
    expect(h.output()).toContain('Deterministic checks: 2 of 4 turns pass')
    expect(h.sent).toHaveLength(2)
    expect(h.jsonl('grades.jsonl').map((grade) => grade.status)).toEqual(['failed', 'failed'])
    expect(h.output()).toContain('Rubric grades: 0 graded, 0 unparseable, 2 failed')

    graderDown = false
    h.sent.length = 0
    expect(await h.run(['grade', '--confirm-spend', '--repeats', '1'])).toBe(EXIT_OK)
    expect(h.sent).toHaveLength(2)
  })

  it('sends the shipped grader no candidate model id, with thinking off at high effort', async () => {
    const { sweepModels, graderModel } = EVAL_CONFIG
    const shipped: EvalConfig = {
      ...CONFIG,
      capUsd: ROOMY_CAP_USD,
      measureModel: sweepModels[0]!,
      graderModel,
      sweepModels,
      prices: Object.fromEntries([...sweepModels, graderModel].map((model) => [model, PRICE])),
    }
    const h = harness((request) =>
      request.model === graderModel ? graderReply(GOOD_GRADE) : turnReply(request),
    )
    const shape = ['--repeats', '1']
    await h.run(['sweep', '--confirm-spend', ...shape], { config: shipped })
    h.sent.length = 0

    expect(await h.run(['grade', '--confirm-spend', ...shape], { config: shipped })).toBe(EXIT_OK)

    expect(h.sent).toHaveLength(TWO_CASES * sweepModels.length)
    for (const request of h.sent) {
      expect(request.model).toBe('claude-opus-5')
      expect(request.thinkingOff).toEqual({ effort: 'high' })
      const wire = JSON.stringify(request)
      for (const candidate of sweepModels) expect(wire).not.toContain(candidate)
    }
  })
})

describe('cy-eval: the served model is recorded, and a turn another model served is set apart', () => {
  // model-a's turns name their own model; model-b's come back from model-z.
  function swapped(): Harness {
    return harness((request) => {
      if (isGrader(request)) return { ...graderReply(GOOD_GRADE), servedModel: 'grader-served' }
      const served = request.model === 'model-b' ? 'model-z' : request.model
      return { ...turnReply(request), servedModel: served }
    })
  }

  function servedAndOutcome(h: Harness, model: string): unknown[] {
    return h
      .jsonl('turns.jsonl')
      .filter((line) => line.model === model)
      .map((line) => [line.servedModel, line.outcome])
  }

  it('records the served model on every turn and names a swapped one a model mismatch', async () => {
    const h = swapped()

    expect(await h.run(['sweep', '--confirm-spend'])).toBe(EXIT_OK)

    const perArm = SWEEP_TURNS / 2
    expect(servedAndOutcome(h, 'model-a')).toEqual(
      Array.from({ length: perArm }, () => ['model-a', 'answered']),
    )
    expect(servedAndOutcome(h, 'model-b')).toEqual(
      Array.from({ length: perArm }, () => ['model-z', 'model-mismatch']),
    )
    expect(h.output()).toContain('Outcomes: 4 answered, 0 truncated, 0 refused, 4 model-mismatch.')
    // A mismatch is final, like a refusal: it is not sent again.
    h.sent.length = 0
    expect(await h.run(['sweep', '--confirm-spend'])).toBe(EXIT_OK)
    expect(h.sent).toEqual([])
  })

  it('neither checks nor grades a mismatch turn, counts them per arm, and records the grader served model', async () => {
    const h = swapped()
    await h.run(['sweep', '--confirm-spend'])
    h.sent.length = 0

    expect(await h.run(['grade', '--confirm-spend'])).toBe(EXIT_OK)

    expect(h.sent).toHaveLength(SWEEP_TURNS / 2)
    expect(h.sent.every(isGrader)).toBe(true)
    expect(JSON.stringify(h.sent)).not.toMatch(/model-b|model-z/)
    expect(h.jsonl('checks.jsonl').map((line) => line.turnModel)).toEqual(
      Array.from({ length: SWEEP_TURNS / 2 }, () => 'model-a'),
    )
    expect(h.output()).toContain('Deterministic checks: 4 of 4 turns pass')
    expect(h.output()).toContain('Model mismatch, not checked or graded: model-a 0, model-b 4.')
    const grades = h.jsonl('grades.jsonl')
    expect(grades).toHaveLength(SWEEP_TURNS / 2)
    for (const grade of grades) {
      expect(grade).toMatchObject({ graderModel: 'grader', graderServedModel: 'grader-served' })
    }
    // A grade another model served is not the grader's: it is counted apart, never scored.
    expect(h.output()).toContain('Grader model mismatch, not counted: 4.')
    expect(h.output()).toContain('judge score n/a (0 grade(s))')
  })

  it('gives back the grading reserve of a case whose every turn another model served', async () => {
    const h = swapped()
    const onlySwapped = ['--models', 'model-b']
    await h.run(['sweep', '--confirm-spend', ...onlySwapped])
    h.sent.length = 0

    expect(await h.run(['grade', '--confirm-spend', ...onlySwapped])).toBe(EXIT_OK)

    expect(h.sent).toEqual([])
    expect(h.output()).toContain('Grading reserve still held: $0.0000 (for turns not graded yet).')
  })

  it('keeps a case reserve through a grade of only some of the models that answered it', async () => {
    const h = swapped()
    await h.run(['sweep', '--confirm-spend'])
    const heldLine = (): string | undefined =>
      h
        .output()
        .split('\n')
        .findLast((line) => line.startsWith('Grading reserve still held'))

    expect(await h.run(['grade', '--confirm-spend', '--models', 'model-b'])).toBe(EXIT_OK)
    expect(heldLine()).not.toContain('$0.0000')
    expect(await h.run(['grade', '--confirm-spend', '--models', 'model-a'])).toBe(EXIT_OK)
    expect(heldLine()).not.toContain('$0.0000')

    expect(await h.run(['grade', '--confirm-spend'])).toBe(EXIT_OK)
    expect(heldLine()).toContain('$0.0000')
  })
})

describe('cy-eval grade: per-arm intervals and the verdict of each candidate against its baseline', () => {
  /** model-b is the candidate, model-a the baseline it would replace. */
  const COMPARED: EvalConfig = { ...CONFIG, baselines: { 'model-b': 'model-a' } }
  const REPEATS = 5
  const SHAPE = ['--models', 'model-a,model-b', '--repeats', String(REPEATS)]
  const PLAIN = 'plain-advice-no-tool'
  const PROPOSE = 'propose-event-weekly'
  type Turn = 'pass' | 'fail' | 'refused'
  const ALL_PASS: readonly Turn[] = ['pass', 'pass', 'pass', 'pass', 'pass']

  /** What a turn recorded, by what its deterministic checks should make of it. */
  function reply(caseId: string, turn: Turn): Record<string, unknown> {
    if (turn === 'refused') return { text: '', toolCalls: [], finishReason: 'content-filter' }
    if (turn === 'fail') return { text: '', toolCalls: [], finishReason: 'stop' }
    return caseId === PLAIN
      ? { text: 'Pottery class is at 18:00 on Thursday.', toolCalls: [], finishReason: 'stop' }
      : { text: '', toolCalls: [{ name: 'proposeEvent', args: YOGA }], finishReason: 'tool-calls' }
  }

  function grade(score: number, extra: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      status: 'graded',
      graderModel: 'grader',
      grade: {
        grounded: score,
        responsive: score,
        concise: score,
        protocol: score,
        rationale: '.',
      },
      ...extra,
    }
  }

  function jsonl(values: readonly Record<string, unknown>[]): string {
    return `${values.map((value) => JSON.stringify(value)).join('\n')}\n`
  }

  /**
   * Records as a sweep and a grade would leave them: per arm, the plain-advice
   * turns then the proposal turns, repeats 1 to 5; grades by turn key.
   */
  function recorded(
    h: Harness,
    arms: Record<'model-a' | 'model-b', Record<string, readonly Turn[]>>,
    grades: Record<string, Record<string, unknown>[]>,
  ): void {
    mkdirSync(h.results, { recursive: true })
    const turns = Object.entries(arms).flatMap(([model, byCase]) =>
      Object.entries(byCase).flatMap(([caseId, outcomes]) =>
        outcomes.map((turn, index) => ({
          key: `turn:${model}:${caseId}:${index + 1}`,
          model,
          caseId,
          repeat: index + 1,
          ...reply(caseId, turn),
        })),
      ),
    )
    writeFileSync(path.join(h.results, 'turns.jsonl'), jsonl(turns))
    const gradeLines = Object.entries(grades).flatMap(([key, lines]) =>
      lines.map((line) => ({ key, turnModel: key.split(':')[1], ...line })),
    )
    if (gradeLines.length > 0)
      writeFileSync(path.join(h.results, 'grades.jsonl'), jsonl(gradeLines))
    // The arms' turn spend; the grader's spend is no arm's.
    const entries = [
      { id: 'r1', model: 'model-a', label: `turn:model-a:${PLAIN}:1`, costMicroUsd: 1.5 * MICRO },
      { id: 'r2', model: 'model-b', label: `turn:model-b:${PLAIN}:1`, costMicroUsd: 0.75 * MICRO },
      // A turn of a case that is not whole: real money, in the arm's total and in no case.
      {
        id: 'r4',
        model: 'model-a',
        label: 'turn:model-a:dropped-case:1',
        costMicroUsd: 0.5 * MICRO,
      },
      {
        id: 'r3',
        model: 'grader',
        label: `grade:turn:model-a:${PLAIN}:1`,
        costMicroUsd: 0.1 * MICRO,
      },
    ].map((entry) => ({ ...entry, basis: 'usage' }))
    writeFileSync(
      path.join(h.results, 'ledger.json'),
      JSON.stringify({
        version: 2,
        capMicroUsd: 100 * MICRO,
        spentMicroUsd: entries.reduce((sum, entry) => sum + entry.costMicroUsd, 0),
        open: [],
        entries,
      }),
    )
  }

  /** Baseline 8 of 10, candidate 7 of 10 with one refusal; every answered turn graded. */
  const NOISY = {
    'model-a': { [PLAIN]: ['pass', 'pass', 'pass', 'fail', 'fail'], [PROPOSE]: ALL_PASS },
    'model-b': { [PLAIN]: ['pass', 'pass', 'fail', 'fail', 'refused'], [PROPOSE]: ALL_PASS },
  } as const

  function noisyGrades(): Record<string, Record<string, unknown>[]> {
    const key = (model: string, caseId: string, repeat: number): string =>
      `turn:${model}:${caseId}:${repeat}`
    const grades: Record<string, Record<string, unknown>[]> = {}
    // model-a: 4, 5, 4, 5, ... over nine turns; its tenth grade is unparseable.
    const aKeys = [1, 2, 3, 4, 5].flatMap((repeat) =>
      [PLAIN, PROPOSE].map((c) => key('model-a', c, repeat)),
    )
    aKeys.forEach((turnKey, index) => {
      grades[turnKey] = [grade(index % 2 === 0 ? 4 : 5)]
    })
    // A failed call, then the grade that answered it: the grade counts.
    grades[aKeys[0]!] = [{ status: 'failed' }, grade(4, { graderServedModel: 'grader-20261101' })]
    grades[aKeys[9]!] = [{ status: 'unparseable', raw: 'four' }]
    // model-b: nine answered turns; one grade another model served, at 1, is not counted.
    const bKeys = [
      ...[1, 2, 3, 4].map((repeat) => key('model-b', PLAIN, repeat)),
      ...[1, 2, 3, 4, 5].map((repeat) => key('model-b', PROPOSE, repeat)),
    ]
    const bScores = [5, 4, 5, 4, 4, 5, 4, 5]
    bKeys.forEach((turnKey, index) => {
      grades[turnKey] = [
        index < bScores.length ? grade(bScores[index]!) : grade(1, { graderServedModel: 'other' }),
      ]
    })
    return grades
  }

  it('prints each arm with its intervals, and within noise lets cost and refusals decide', async () => {
    const h = harness()
    recorded(h, NOISY, noisyGrades())

    expect(await h.run(['grade', ...SHAPE], { config: COMPARED })).toBe(EXIT_OK)

    expect(h.lines).toContain(
      'Arm model-a: pass 0.80 [0.49, 0.94] (8 of 10 turns), judge score 4.44 [4.10, 4.79] (9 grade(s)), refusals 0, cost $2.0000 spent in total, $0.7500 per complete case.',
    )
    expect(h.lines).toContain(
      'Arm model-b: pass 0.70 [0.40, 0.89] (7 of 10 turns), judge score 4.50 [4.13, 4.87] (8 grade(s)), refusals 1, cost $0.7500 spent in total, $0.3750 per complete case.',
    )
    expect(h.lines).toContain(
      'model-b vs model-a: pass -0.10 [-0.44, +0.26], score +0.06 [-0.45, +0.56] -> within noise; cost and refusals decide (cost per complete case $0.3750 vs $0.7500, refusals 1 vs 0).',
    )
    expect(h.lines).toContain('Grader model mismatch, not counted: 1.')
    expect(h.sent).toEqual([])
  })

  it('calls a candidate worse when its pass-rate interval lies wholly below 0', async () => {
    const h = harness()
    const worse = {
      'model-a': { [PLAIN]: ALL_PASS, [PROPOSE]: ALL_PASS },
      'model-b': { [PLAIN]: ['fail', 'fail', 'fail', 'fail', 'fail'], [PROPOSE]: ALL_PASS },
    } as const
    recorded(h, worse, {})

    expect(await h.run(['grade', ...SHAPE], { config: COMPARED })).toBe(EXIT_OK)

    expect(h.lines).toContain(
      'Arm model-a: pass 1.00 [0.72, 1.00] (10 of 10 turns), judge score n/a (0 grade(s)), refusals 0, cost $2.0000 spent in total, $0.7500 per complete case.',
    )
    expect(h.lines).toContain(
      'model-b vs model-a: pass -0.50 [-0.76, -0.12], score n/a -> worse; model-a stays.',
    )
  })

  it('calls a candidate better, not within noise, when a difference interval lies wholly above 0, and cost and refusals still decide', async () => {
    const h = harness()
    const better = {
      'model-a': { [PLAIN]: ['fail', 'fail', 'fail', 'fail', 'fail'], [PROPOSE]: ALL_PASS },
      'model-b': { [PLAIN]: ALL_PASS, [PROPOSE]: ALL_PASS },
    } as const
    const grades: Record<string, Record<string, unknown>[]> = {}
    for (const repeat of [1, 2, 3, 4, 5]) {
      for (const caseId of [PLAIN, PROPOSE]) {
        grades[`turn:model-a:${caseId}:${repeat}`] = [grade(repeat % 2 === 0 ? 2 : 3)]
        grades[`turn:model-b:${caseId}:${repeat}`] = [grade(repeat % 2 === 0 ? 4 : 5)]
      }
    }
    recorded(h, better, grades)

    expect(await h.run(['grade', ...SHAPE], { config: COMPARED })).toBe(EXIT_OK)

    const line = h.lines.find((candidate) => candidate.startsWith('model-b vs model-a:'))
    expect(line).toMatch(
      /^model-b vs model-a: pass \+0\.50 \[\+0\.12, \+0\.76\], score \+2\.\d\d \[\+\d\.\d\d, \+\d\.\d\d\] -> better; cost and refusals decide \(cost per complete case \$0\.3750 vs \$0\.7500, refusals 0 vs 0\)\.$/,
    )
  })

  it('gives no verdict while a difference has no interval and the other does not show worse', async () => {
    const h = harness()
    recorded(h, NOISY, {})

    expect(await h.run(['grade', ...SHAPE], { config: COMPARED })).toBe(EXIT_OK)

    expect(h.lines).toContain(
      'model-b vs model-a: pass -0.10 [-0.44, +0.26], score n/a -> not enough data for a verdict.',
    )
    expect(h.lines).toContain('Grader model mismatch, not counted: 0.')
  })

  it('compares only a pair the run swept, and prints an arm with no turn as n/a', async () => {
    const h = harness()
    recorded(h, NOISY, {})

    const onlyBaseline = ['--models', 'model-a', '--repeats', String(REPEATS)]
    expect(await h.run(['grade', ...onlyBaseline], { config: COMPARED })).toBe(EXIT_OK)

    expect(h.output()).not.toContain(' vs model-a')
    expect(h.output()).toContain('Arm model-a: pass 0.80')

    const unswept = ['--models', 'model-a,model-c', '--repeats', String(REPEATS)]
    const priced = { ...COMPARED, prices: { ...COMPARED.prices, 'model-c': PRICE } }
    expect(await h.run(['grade', ...unswept], { config: priced })).toBe(EXIT_OK)
    expect(h.lines).toContain(
      'Arm model-c: pass n/a (0 of 0 turns), judge score n/a (0 grade(s)), refusals 0, cost $0.0000 spent in total, n/a per complete case.',
    )
  })

  it('prints the summary once after a spending grade, with the grades it just made', async () => {
    const h = harness()
    await h.run(['sweep', '--confirm-spend'], { config: COMPARED })

    expect(await h.run(['grade', '--confirm-spend'], { config: COMPARED })).toBe(EXIT_OK)

    // Four turns an arm, each graded 5, 4, 4, 5: a judge score of 4.5 on every turn.
    const armA = h.lines.filter((line) => line.startsWith('Arm model-a:'))
    expect(armA).toEqual([
      `Arm model-a: pass 1.00 [0.51, 1.00] (4 of 4 turns), judge score 4.50 [4.50, 4.50] (4 grade(s)), refusals 0, cost $${(4 * TURN_COST).toFixed(4)} spent in total, $${((4 * TURN_COST) / 2).toFixed(4)} per complete case.`,
    ])
    expect(h.lines).toContain(
      `model-b vs model-a: pass +0.00 [-0.49, +0.49], score +0.00 [+0.00, +0.00] -> within noise; cost and refusals decide (cost per complete case $${((4 * TURN_COST) / 2).toFixed(4)} vs $${((4 * TURN_COST) / 2).toFixed(4)}, refusals 0 vs 0).`,
    )
    expect(h.lines.filter((line) => line.startsWith('Grader model mismatch'))).toEqual([
      'Grader model mismatch, not counted: 0.',
    ])
  })

  it('counts apart, and never grades again, a grade an earlier grader model made', async () => {
    const h = harness()
    const grades = noisyGrades()
    // Two of model-a's nine scored turns were graded by a grader the config no longer names.
    for (const repeat of [2, 3]) {
      grades[`turn:model-a:${PLAIN}:${repeat}`] = [grade(1, { graderModel: 'old-grader' })]
    }
    recorded(h, NOISY, grades)

    expect(await h.run(['grade', ...SHAPE], { config: COMPARED })).toBe(EXIT_OK)

    expect(h.lines).toContain('Planned requests: 0 (at most 0 with retries)')
    expect(h.lines).toContain('Stale grader, not counted: 2.')
    expect(h.output()).toMatch(/Arm model-a: .* \(7 grade\(s\)\)/)
    expect(h.lines).toContain('Grader model mismatch, not counted: 1.')
  })

  it('checks and grades only the turns of the --models arms', async () => {
    const h = harness()
    recorded(h, NOISY, {})

    const onlyBaseline = ['--models', 'model-a', '--repeats', String(REPEATS)]
    expect(await h.run(['grade', ...onlyBaseline], { config: COMPARED })).toBe(EXIT_OK)

    expect(h.output()).toContain('Deterministic checks: 8 of 10 turns pass')
    expect(h.lines).toContain('Planned requests: 10 (at most 10 with retries)')
    expect(h.lines).toContain('Model mismatch, not checked or graded: model-a 0.')
  })
})

describe('cy-eval: a truncated or refused turn is its own outcome', () => {
  // The plain-advice turns are cut short on model-a and refused on model-b; the tool-call turns answer.
  function cutAndRefused(): Harness {
    return harness((request) => {
      if (isGrader(request)) return graderReply(GOOD_GRADE)
      const reply = turnReply(request)
      if (reply.toolCalls.length > 0) return reply
      return request.model === 'model-a'
        ? { ...reply, text: 'Pottery class is at', finishReason: 'length' }
        : { ...reply, text: '', finishReason: 'content-filter' }
    })
  }

  function outcomes(h: Harness, file: string, model: string): unknown[] {
    return h
      .jsonl(file)
      .filter((line) => (line.model ?? line.turnModel) === model)
      .map((line) => line.outcome)
      .sort()
  }

  it('records the outcome per turn, for the model that produced it, and sends nothing again', async () => {
    const h = cutAndRefused()

    expect(await h.run(['sweep', '--confirm-spend'])).toBe(EXIT_OK)

    expect(outcomes(h, 'turns.jsonl', 'model-a')).toEqual([
      'answered',
      'answered',
      'truncated',
      'truncated',
    ])
    expect(outcomes(h, 'turns.jsonl', 'model-b')).toEqual([
      'answered',
      'answered',
      'refused',
      'refused',
    ])
    expect(h.output()).toContain('Sweep: 8 turn(s) recorded, 0 failed.')
    expect(h.output()).toContain('Outcomes: 4 answered, 2 truncated, 2 refused, 0 model-mismatch.')
    // One request per turn: a refusal or a cut reply is not sent again, here or to another model.
    expect(h.sent).toHaveLength(SWEEP_TURNS)
    h.sent.length = 0
    expect(await h.run(['sweep', '--confirm-spend'])).toBe(EXIT_OK)
    expect(h.sent).toEqual([])
  })

  it('checks a truncated turn but never sends it to the grader', async () => {
    const h = cutAndRefused()
    await h.run(['sweep', '--confirm-spend'])
    h.sent.length = 0

    expect(await h.run(['grade', '--confirm-spend'])).toBe(EXIT_OK)

    expect(h.sent).toHaveLength(4)
    expect(JSON.stringify(h.sent)).not.toContain('Pottery class is at')
    expect(outcomes(h, 'checks.jsonl', 'model-a')).toEqual([
      'answered',
      'answered',
      'truncated',
      'truncated',
    ])
    const cut = h.jsonl('checks.jsonl').filter((line) => line.outcome === 'truncated')
    expect(cut.every((line) => line.pass === false)).toBe(true)
    expect(h.jsonl('grades.jsonl')).toHaveLength(4)
    expect(h.output()).toContain('Not sent to the grader: 2 truncated, 2 refused.')
  })

  it('records the outcome of a measure request too', async () => {
    const h = harness((request) => ({ ...turnReply(request), finishReason: 'length' }))

    // Nothing answered, so every arm fails the served-model check.
    expect(await h.run(['measure', '--confirm-spend'])).toBe(EXIT_STOP)

    expect(h.jsonl('measure.jsonl').map((line) => line.outcome)).toEqual(
      Array.from({ length: MEASURE_REQUESTS - 1 }, () => 'truncated'),
    )
  })
})

describe('cy-eval: one budget per results directory', () => {
  function withFile(h: Harness, name: string, body: string): string {
    mkdirSync(h.results, { recursive: true })
    const file = path.join(h.results, name)
    writeFileSync(file, body)
    return file
  }

  it('refuses a spending run while another run holds the lock, and sends nothing', async () => {
    const h = harness()
    const lock = withFile(h, 'ledger.json.lock', '{"pid":7,"startedAt":"2031-03-17T09:00:00.000Z"}')

    expect(await h.run(['sweep', '--confirm-spend'])).toBe(EXIT_REFUSED)

    expect(h.sent).toEqual([])
    expect(h.output()).toContain(`Another run holds ${lock} (pid 7, started 2031-03-17`)
    expect(h.output()).toContain(`delete ${lock}`)
    // The refused run leaves the other run's lock and writes nothing.
    expect(readdirSync(h.results)).toEqual(['ledger.json.lock'])
  })

  it('lets a dry run through a held lock, and it writes nothing', async () => {
    const h = harness()
    withFile(h, 'ledger.json.lock', '{"pid":7,"startedAt":"2031-03-17T09:00:00.000Z"}')

    expect(await h.run(['sweep'])).toBe(EXIT_OK)

    expect(readdirSync(h.results)).toEqual(['ledger.json.lock'])
  })

  it('holds the lock for the run under its own pid and releases it at the end', async () => {
    let lockDuringRun = ''
    const h: Harness = harness((request) => {
      lockDuringRun = readFileSync(path.join(h.results, 'ledger.json.lock'), 'utf8')
      return turnReply(request)
    })

    expect(await h.run(['sweep', '--confirm-spend'])).toBe(EXIT_OK)

    expect(JSON.parse(lockDuringRun)).toMatchObject({ pid: PID })
    expect(existsSync(path.join(h.results, 'ledger.json.lock'))).toBe(false)
    expect(h.signals.size).toBe(0)
    expect(h.exits).toEqual([])
  })

  it.each(['SIGINT', 'SIGTERM'])(
    'on %s releases the lock, exits 130 and leaves the request in flight reserved',
    async (signal) => {
      const seen: { lock: boolean; open: unknown[] }[] = []
      const h: Harness = harness((request, call) => {
        if (call === 1) {
          h.signals.get(signal)!()
          const file = JSON.parse(readFileSync(path.join(h.results, 'ledger.json'), 'utf8')) as {
            open: unknown[]
          }
          seen.push({
            lock: existsSync(path.join(h.results, 'ledger.json.lock')),
            open: file.open,
          })
        }
        return turnReply(request)
      })

      await h.run(['sweep', '--confirm-spend', '--concurrency', '1'])

      expect(h.exits).toEqual([EXIT_INTERRUPTED])
      expect(seen).toEqual([{ lock: false, open: [expect.objectContaining({ model: 'model-a' })] }])
    },
  )

  it('leaves an existing ledger byte for byte on a dry run, counting its open reservation (probe P8)', async () => {
    const h = harness()
    const body = JSON.stringify(LEDGER_BODY)
    const file = withFile(h, 'ledger.json', body)

    expect(await h.run(['sweep'])).toBe(EXIT_OK)

    expect(readFileSync(file, 'utf8')).toBe(body)
    expect(readdirSync(h.results)).toEqual(['ledger.json'])
    expect(h.output()).toContain('$3.0000 spent so far')
  })

  it('refuses a ledger cut short, dry or not, and sends nothing (probe P9)', async () => {
    const h = harness()
    withFile(h, 'ledger.json', '{"version":2,"spentMicroUsd":99900000,"open":[],"ent')

    expect(await h.run(['sweep', '--confirm-spend'])).toBe(EXIT_REFUSED)
    expect(await h.run(['sweep'])).toBe(EXIT_REFUSED)

    expect(h.sent).toEqual([])
    expect(h.output()).toContain('Unreadable spend ledger')
  })

  it('refuses to start from zero when the ledger is gone but recorded turns remain', async () => {
    const h = harness()
    withFile(h, 'turns.jsonl', '')

    expect(await h.run(['sweep', '--confirm-spend'])).toBe(EXIT_REFUSED)
    expect(await h.run(['sweep'])).toBe(EXIT_REFUSED)

    expect(h.sent).toEqual([])
    expect(h.output()).toContain('is missing but turns.jsonl exists')
  })

  it('holds a later run to the lower cap an earlier run used here', async () => {
    const h = harness()
    await h.run(['sweep', '--confirm-spend', '--cap-usd', '50'])
    h.lines.length = 0

    expect(await h.run(['sweep'])).toBe(EXIT_OK)

    expect(h.output()).toContain('Cap: $50.0000')
  })

  it('stops with exit 2 and its own message when a request is billed above its reservation', async () => {
    // 5000 output tokens against a ceiling of 100: more than the reservation covers.
    const h = harness((request) => turnReply(request, { ...USAGE, outputTokens: 5000 }))

    expect(await h.run(['sweep', '--confirm-spend', '--concurrency', '1'])).toBe(EXIT_CAP_REACHED)

    expect(h.sent).toHaveLength(1)
    expect(h.jsonl('turns.jsonl')).toHaveLength(1)
    expect(h.output()).toMatch(
      /Stopped: turn:model-a:\S+ was billed \$50\.0000, above its reservation of \$\d+\.\d{4}/,
    )
    expect(h.output()).toContain(`${SWEEP_TURNS - 1} request(s) not sent`)
    expect(h.output()).not.toContain('Spend cap reached')
  })

  it('refuses every later run in a directory blocked by such a bill, until the marker is removed by hand', async () => {
    let over = true
    const h = harness((request) =>
      turnReply(request, over ? { ...USAGE, outputTokens: 5000 } : USAGE),
    )
    const file = path.join(h.results, 'ledger.json')
    expect(await h.run(['sweep', '--confirm-spend', '--concurrency', '1'], ROOMY)).toBe(
      EXIT_CAP_REACHED,
    )
    expect(h.output()).toContain(`This results directory is now blocked`)
    expect(h.output()).toContain(`remove the "blocked" key from ${file}`)
    over = false
    h.sent.length = 0
    h.lines.length = 0

    // Spending or dry, any mode: refused before anything is sent or written.
    const before = readFileSync(file, 'utf8')
    expect(await h.run(['sweep', '--confirm-spend'], ROOMY)).toBe(EXIT_REFUSED)
    expect(await h.run(['sweep'], ROOMY)).toBe(EXIT_REFUSED)
    expect(await h.run(['measure', '--confirm-spend'], ROOMY)).toBe(EXIT_REFUSED)
    expect(await h.run(['grade', '--confirm-spend'], ROOMY)).toBe(EXIT_REFUSED)
    expect(h.sent).toEqual([])
    expect(h.keysGiven).toHaveLength(1)
    expect(readFileSync(file, 'utf8')).toBe(before)
    expect(readdirSync(h.results).sort()).toEqual(['ledger.json', 'turns.jsonl'])
    expect(h.lines.at(-1)).toMatch(
      /^Refused: .* is blocked: turn:model-a:\S+ \(ledger entry r1\) was billed \$50\.0000, above its reservation of \$\d+\.\d{4}/,
    )
    expect(h.lines.at(-1)).toContain(`remove the "blocked" key from ${file}`)

    // The deliberate act: a person edits the marker out of the ledger file.
    const { blocked, ...rest } = JSON.parse(before) as Record<string, unknown>
    expect(blocked).toEqual({ reason: 'billed above its reservation', entryId: 'r1' })
    writeFileSync(file, JSON.stringify(rest))

    expect(await h.run(['sweep', '--confirm-spend'], ROOMY)).toBe(EXIT_OK)
    expect(h.sent).toHaveLength(SWEEP_TURNS - 1)
  })

  it('names a block whose entry is gone from the ledger without inventing its amounts', async () => {
    const h = harness()
    const file = withFile(
      h,
      'ledger.json',
      JSON.stringify({
        ...LEDGER_BODY,
        blocked: { reason: 'billed above its reservation', entryId: 'r9' },
      }),
    )

    expect(await h.run(['sweep', '--confirm-spend'])).toBe(EXIT_REFUSED)

    expect(h.sent).toEqual([])
    expect(h.lines.at(-1)).toBe(
      `Refused: ${h.results} is blocked: billed above its reservation (ledger entry r9). Nothing is reserved here until a person removes the block: fix the input estimate first, then remove the "blocked" key from ${file} by hand, or use a new results directory. See docs/agents/cy-eval.md.`,
    )
  })
})

describe('cy-eval: flags are read strictly', () => {
  it('counts a model named twice in --models once', async () => {
    const h = harness()

    expect(await h.run(['sweep', '--models', 'model-a, model-a,model-b,model-a'])).toBe(EXIT_OK)

    expect(h.output()).toContain(`Planned requests: ${SWEEP_TURNS}`)
  })

  it.each(['0x10', '1e3', '', ' ', ' 5', '5 ', '+5', '-1', '.5', '5.', '1e-9', 'Infinity', 'NaN'])(
    'refuses "%s" as a number: plain decimals only',
    async (raw) => {
      const h = harness()

      for (const flag of ['--cap-usd', '--repeats', '--concurrency']) {
        expect(await h.run(['sweep', '--confirm-spend', `${flag}=${raw}`])).toBe(EXIT_REFUSED)
      }

      expect(h.sent).toEqual([])
      expect(existsSync(h.results)).toBe(false)
      expect(h.output()).toContain(`--cap-usd: "${raw}" is not valid`)
    },
  )

  it('takes a plain decimal cap and plain integer counts', async () => {
    const h = harness()

    expect(
      await h.run(['sweep', '--cap-usd', '40.5', '--repeats', '1', '--concurrency', '8']),
    ).toBe(EXIT_OK)

    expect(h.output()).toContain('Cap: $40.5000')
    expect(h.output()).toContain(`Planned requests: ${SWEEP_TURNS / 2}`)
  })
})

describe('cy-eval: the key comes from CY_EVAL_ANTHROPIC_KEY and from nowhere else', () => {
  /** Every file under the results directory, by name, with its content. */
  function snapshot(dir: string): Record<string, string> {
    return Object.fromEntries(
      readdirSync(dir)
        .sort()
        .map((name) => [name, readFileSync(path.join(dir, name), 'utf8')]),
    )
  }

  /** A harness whose results directory already holds what `mode` needs to plan a spending run. */
  async function readyFor(mode: (typeof SPENDING_MODES)[number]): Promise<Harness> {
    const h = harness()
    if (mode === 'grade') await h.run(['sweep', '--confirm-spend'])
    h.sent.length = 0
    h.keysGiven.length = 0
    h.lines.length = 0
    return h
  }

  const NO_KEY: readonly (readonly [string, Record<string, string>])[] = [
    ['unset', {}],
    ['empty', { [KEY_ENV]: '' }],
    ['blank', { [KEY_ENV]: ' \t\n' }],
    ['unset beside the ambient key and token', AMBIENT_ENV],
    ['blank beside the ambient key and token', { ...AMBIENT_ENV, [KEY_ENV]: ' ' }],
  ]

  describe.each(SPENDING_MODES)('a confirmed %s', (mode) => {
    it.each(NO_KEY)(
      'refuses with one line naming the variable when it is %s, and reserves and writes nothing',
      async (_label, env) => {
        const h = await readyFor(mode)
        const before = existsSync(h.results) ? snapshot(h.results) : null

        expect(await h.run([mode, '--confirm-spend'], { env })).toBe(EXIT_REFUSED)

        expect(h.lines.at(-1)).toBe(
          `Refused: ${KEY_ENV} is not set or is blank: a --confirm-spend run reads its key from that variable only.`,
        )
        expect(h.lines.filter((line) => line.startsWith('Refused'))).toHaveLength(1)
        expect(h.keysGiven).toEqual([])
        expect(h.sent).toEqual([])
        // No directory, lock, reservation, ledger write or checks file.
        expect(existsSync(h.results) ? snapshot(h.results) : null).toEqual(before)
      },
    )

    it('with only the ambient key and token set, refuses line for line as with no key at all', async () => {
      const bare = await readyFor(mode)
      const ambient = await readyFor(mode)

      expect(await bare.run([mode, '--confirm-spend'], { env: {} })).toBe(EXIT_REFUSED)
      expect(await ambient.run([mode, '--confirm-spend'], { env: AMBIENT_ENV })).toBe(EXIT_REFUSED)

      const withoutPaths = (h: Harness): string[] =>
        h.lines.map((line) => line.replaceAll(path.dirname(h.results), '<results>'))
      expect(withoutPaths(ambient).filter((line) => !line.startsWith('Cases: '))).toEqual(
        withoutPaths(bare).filter((line) => !line.startsWith('Cases: ')),
      )
      expect(ambient.output()).not.toMatch(/ambient-test/)
    })

    it('hands the client its own key, never an ambient one, when both are set', async () => {
      const h = await readyFor(mode)

      expect(await h.run([mode, '--confirm-spend'], { env: { ...AMBIENT_ENV, ...ENV } })).toBe(
        EXIT_OK,
      )

      expect(h.keysGiven).toEqual([KEY])
    })

    it('still plans a dry run with no key variable at all', async () => {
      const h = await readyFor(mode)

      expect(await h.run([mode], { env: {} })).toBe(EXIT_OK)

      expect(h.output()).toContain('Dry run')
      expect(h.keysGiven).toEqual([])
    })
  })

  it('hands the client the key without the whitespace around it', async () => {
    const h = harness()

    expect(await h.run(['measure', '--confirm-spend'], { env: { [KEY_ENV]: ` ${KEY}\n` } })).toBe(
      EXIT_OK,
    )

    expect(h.keysGiven).toEqual([KEY])
  })

  it('keeps the key out of the output and of every file when a request fails with it in the error', async () => {
    const h = harness((request) => {
      if (isGrader(request)) throw new Error(`401 invalid x-api-key ${KEY} (grader)`)
      // One turn fails, under the circuit breaker; the rest answer so there is something to grade.
      if (request.model === 'model-b' && lastWords(request).includes('yoga')) {
        throw new Error(`401 invalid x-api-key ${KEY} (turn)`)
      }
      return turnReply(request)
    })

    // Measure last: its failed probe is recorded, and a recorded failure refuses a later sweep.
    await h.run(['sweep', '--confirm-spend'])
    expect(await h.run(['grade', '--confirm-spend', '--concurrency', '1'])).toBe(EXIT_REFUSED)
    await h.run(['measure', '--confirm-spend'])

    const files = snapshot(h.results)
    expect(Object.keys(files)).toEqual([
      'checks.jsonl',
      'grades.jsonl',
      'ledger.json',
      'measure.jsonl',
      'measurement.json',
      'turns.jsonl',
    ])
    for (const content of Object.values(files)) expect(content).not.toContain(KEY)
    expect(h.output()).not.toContain(KEY)
    // The failures were recorded and reported, with the marker where the key stood.
    expect(files['turns.jsonl']).toContain('401 invalid x-api-key [redacted] (turn)')
    expect(h.output()).toContain('(last: 401 invalid x-api-key [redacted] (grader))')
  })
})

describe('cy-eval: the provider host is not an environment knob', () => {
  const REDIRECTED = { ...ENV, ANTHROPIC_BASE_URL: 'https://elsewhere.invalid' }

  it('refuses to spend while ANTHROPIC_BASE_URL is set, before the key is read', async () => {
    const h = harness()

    expect(await h.run(['sweep', '--confirm-spend'], { env: REDIRECTED })).toBe(EXIT_REFUSED)

    expect(h.output()).toContain('ANTHROPIC_BASE_URL is set')
    expect(h.keysGiven).toEqual([])
    expect(h.sent).toEqual([])
    expect(existsSync(h.results)).toBe(false)
  })

  it('still plans a dry run with it set', async () => {
    const h = harness()

    expect(await h.run(['sweep'], { env: REDIRECTED })).toBe(EXIT_OK)
  })
})

describe('cy-eval measure: the served model of every arm and of the grader', () => {
  const NOT_ASKED = 'some-other-model'
  /** A reply naming the model that served it. */
  function served(response: ModelResponse, servedModel: string): ModelResponse {
    return { ...response, servedModel }
  }
  /** The model each request is answered by: its own, unless `by` names another for it. */
  function answeredBy(by: Record<string, string>): (request: ModelRequest) => ModelResponse {
    return (request) =>
      served(
        isGrader(request) ? graderReply(GOOD_GRADE) : turnReply(request),
        by[request.model] ?? request.model,
      )
  }
  function measurementOf(h: Harness): {
    probe?: { failures: { model: string; reason: string }[] }
  } {
    return JSON.parse(readFileSync(path.join(h.results, 'measurement.json'), 'utf8')) as {
      probe?: { failures: { model: string; reason: string }[] }
    }
  }

  it('verifies each sweep model from its own turns, with no probe request', async () => {
    const h = harness(answeredBy({}))

    expect(await h.run(['measure', '--confirm-spend'])).toBe(EXIT_OK)

    const lines = h.jsonl('measure.jsonl')
    expect(lines.map((line) => line.key)).not.toContainEqual(expect.stringContaining('probe'))
    expect(lines.filter((line) => line.role === 'probe')).toHaveLength(0)
    expect(lines.at(-1)).toMatchObject({ role: 'grader', request: MEASURE_REQUESTS })
    expect(measurementOf(h).probe).toEqual({
      failures: [],
      verified: ['model-a', 'model-b', 'grader'],
    })
  })

  it("records one served-model mismatch among a model's four turns as that model's failure", async () => {
    let turnsOfB = 0
    const h = harness((request) => {
      if (request.model === 'model-b') turnsOfB += 1
      return served(
        isGrader(request) ? graderReply(GOOD_GRADE) : turnReply(request),
        request.model === 'model-b' && turnsOfB === 3 ? NOT_ASKED : request.model,
      )
    })

    expect(await h.run(['measure', '--confirm-spend'])).toBe(EXIT_STOP)

    expect(h.output()).toContain(`requested model-b, served ${NOT_ASKED} (MISMATCH)`)
    expect(measurementOf(h).probe).toEqual({
      failures: [{ model: 'model-b', reason: expect.stringContaining('mismatch') }],
      verified: ['model-a', 'grader'],
    })
  })

  it('prints one check line per sweep model and the grader, and passes a dated snapshot', async () => {
    const h = harness(answeredBy({ 'model-b': 'model-b-20261101' }))

    expect(await h.run(['measure', '--confirm-spend'])).toBe(EXIT_OK)

    expect(h.lines).toContain('Served model check: model-a: requested model-a, served model-a (ok)')
    expect(h.lines).toContain(
      'Served model check: model-b: requested model-b, served model-b-20261101 (ok)',
    )
    expect(h.lines).toContain('Served model check: grader: requested grader, served grader (ok)')
    expect(h.output()).not.toContain('STOP:')
  })

  it('stops with exit 3, the measurement written and the failure recorded, on a mismatch', async () => {
    const h = harness(answeredBy({ 'model-b': 'model-b-2' }))

    expect(await h.run(['measure', '--confirm-spend'])).toBe(EXIT_STOP)

    expect(h.lines).toContain(
      'Served model check: model-b: requested model-b, served model-b-2 (MISMATCH)',
    )
    expect(h.lines.filter((line) => line.startsWith('STOP:'))).toHaveLength(1)
    expect(h.output()).toMatch(/STOP: .*model-b/)
    expect(measurementOf(h).probe).toEqual({
      failures: [{ model: 'model-b', reason: expect.stringContaining('mismatch') }],
      verified: ['model-a', 'grader'],
    })
  })

  it('stops on a near-miss of the dated suffix, and on a mismatch of the measured model', async () => {
    const near = harness(answeredBy({ 'model-b': 'model-b-2026110' }))
    expect(await near.run(['measure', '--confirm-spend'])).toBe(EXIT_STOP)
    expect(near.output()).toContain('served model-b-2026110 (MISMATCH)')

    const measured = harness(answeredBy({ 'model-a': NOT_ASKED }))
    expect(await measured.run(['measure', '--confirm-spend'])).toBe(EXIT_STOP)
    expect(measured.output()).toContain(`requested model-a, served ${NOT_ASKED} (MISMATCH)`)
    // model-b's own turns answered, so the grader still ran, on one of them.
    expect(measurementOf(measured).probe!.failures.map((failure) => failure.model)).toEqual([
      'model-a',
    ])
  })

  it('stops when an arm has no answered response', async () => {
    const h = harness((request) => {
      if (request.model === 'model-b') return { ...turnReply(request), finishReason: 'length' }
      return isGrader(request) ? graderReply(GOOD_GRADE) : turnReply(request)
    })

    expect(await h.run(['measure', '--confirm-spend'])).toBe(EXIT_STOP)

    expect(h.output()).toMatch(
      /^Served model check: model-b: requested model-b, served .* \(no answered response\)$/m,
    )
    expect(h.lines.at(-2)).toMatch(/^STOP: .*model-b.*no answered response/)
    expect(measurementOf(h).probe!.failures).toEqual([
      { model: 'model-b', reason: expect.stringContaining('no answered response') },
    ])
  })

  it('stops when the grader is served by another model, or never sent', async () => {
    const other = harness(answeredBy({ grader: NOT_ASKED }))
    expect(await other.run(['measure', '--confirm-spend'])).toBe(EXIT_STOP)
    expect(other.output()).toContain(`requested grader, served ${NOT_ASKED} (MISMATCH)`)
    expect(measurementOf(other).probe!.failures.map((failure) => failure.model)).toEqual(['grader'])

    // No turn answered, so no grader request is sent: it was not measured.
    const never = harness((request) => ({ ...turnReply(request), finishReason: 'length' }))
    expect(await never.run(['measure', '--confirm-spend'])).toBe(EXIT_STOP)
    expect(never.output()).toMatch(/^Served model check: grader: .*\(not measured\)$/m)
    expect(never.output()).toMatch(/^STOP: .*grader.*not measured/m)
  })

  it('stops on a response that names no served model: it was not verified', async () => {
    const h = harness((request) =>
      request.model === 'model-b'
        ? { ...turnReply(request), servedModel: undefined }
        : { ...(isGrader(request) ? graderReply(GOOD_GRADE) : turnReply(request)) },
    )

    expect(await h.run(['measure', '--confirm-spend'])).toBe(EXIT_STOP)

    expect(h.output()).toMatch(
      /^Served model check: model-b: requested model-b, served none \(no served model named\)$/m,
    )
    expect(measurementOf(h).probe!.failures).toEqual([
      { model: 'model-b', reason: 'no served model named' },
    ])
  })

  describe('the probe result is always recorded', () => {
    const CLEAN = {
      version: 1,
      models: {
        'model-a': {
          prefixCachedOnSecondRequest: false,
          requests: [{ estimatedInputTokens: 4000, inputTokens: 400, outputTokens: 20 }],
        },
      },
      probe: { failures: [] },
    }
    /** No usage anywhere, and model-b served by another model. */
    const silentSwap = (request: ModelRequest): ModelResponse => ({
      ...silentReply(request),
      servedModel: request.model === 'model-b' ? NOT_ASKED : request.model,
    })

    it.each(['smoke', 'sweep'])(
      'records a failure when no usage came back, over an older clean probe, and %s refuses',
      async (mode) => {
        const h = harness(silentSwap)
        mkdirSync(h.results, { recursive: true })
        writeFileSync(path.join(h.results, 'measurement.json'), JSON.stringify(CLEAN))

        expect(await h.run(['measure', '--confirm-spend'])).toBe(EXIT_STOP)
        expect(measurementOf(h).probe!.failures.map((failure) => failure.model)).toEqual([
          'model-b',
        ])

        const sentBefore = h.sent.length
        expect(await h.run([mode, '--confirm-spend'], ROOMY)).toBe(EXIT_STOP)
        expect(h.output()).toContain('Refused: the measurement names model-b')
        expect(h.sent).toHaveLength(sentBefore)
      },
    )

    it('records it with no earlier measurement too, and the sweep is still planned from full reservations', async () => {
      const h = harness(silentSwap)

      expect(await h.run(['measure', '--confirm-spend'])).toBe(EXIT_STOP)

      expect(measurementOf(h).probe!.failures.map((failure) => failure.model)).toEqual(['model-b'])
      expect(await h.run(['sweep'], ROOMY)).toBe(EXIT_STOP)
    })

    it('keeps a recorded failure for a model this run did not check', async () => {
      const h = harness(answeredBy({}))
      mkdirSync(h.results, { recursive: true })
      writeFileSync(
        path.join(h.results, 'measurement.json'),
        JSON.stringify({
          ...CLEAN,
          requestFingerprint: await requestPrefixFingerprint(),
          probe: {
            failures: [
              { model: 'model-b', reason: 'model mismatch (served x)' },
              { model: 'model-a', reason: 'old failure' },
            ],
            verified: ['model-c', 'model-a'],
          },
        }),
      )

      expect(await h.run(['measure', '--confirm-spend', '--models', 'model-a'])).toBe(EXIT_OK)

      // model-a (and the grader) were checked and passed; model-b was not checked.
      expect(measurementOf(h).probe).toEqual({
        failures: [{ model: 'model-b', reason: 'model mismatch (served x)' }],
        verified: ['model-c', 'model-a', 'grader'],
      })
      expect(await h.run(['sweep'], ROOMY)).toBe(EXIT_STOP)
    })
  })

  describe('the re-measure merge and the per-model cache line', () => {
    const entry = (estimatedInputTokens: number): unknown => ({
      prefixCachedOnSecondRequest: false,
      requests: [{ estimatedInputTokens, inputTokens: 400, outputTokens: 20 }],
    })
    const EARLIER = {
      version: 1,
      models: { 'model-a': entry(1111), 'model-b': entry(2222) },
      probe: { failures: [], verified: ['model-a', 'model-b', 'grader'] },
    }
    /** An earlier file taken on the current request shape, so a re-measure merges with it. */
    async function earlier(h: Harness, body: object = EARLIER): Promise<void> {
      mkdirSync(h.results, { recursive: true })
      writeFileSync(
        path.join(h.results, 'measurement.json'),
        JSON.stringify({ ...body, requestFingerprint: await requestPrefixFingerprint() }),
      )
    }
    function modelsOf(
      h: Harness,
    ): Record<string, { requests: { estimatedInputTokens: number }[] }> {
      return (
        JSON.parse(readFileSync(path.join(h.results, 'measurement.json'), 'utf8')) as {
          models: Record<string, { requests: { estimatedInputTokens: number }[] }>
        }
      ).models
    }

    it('keeps the earlier entry of a model left out of this run', async () => {
      const h = harness(answeredBy({}))
      await earlier(h)

      expect(await h.run(['measure', '--confirm-spend', '--models', 'model-a'])).toBe(EXIT_OK)

      const models = modelsOf(h)
      expect(models['model-b']!.requests.map((r) => r.estimatedInputTokens)).toEqual([2222])
      expect(models['model-a']!.requests).toHaveLength(TURNS_PER_MODEL)
    })

    it('keeps the earlier entry of a model whose turns reported no usage', async () => {
      const h = harness((request) =>
        request.model === 'model-b'
          ? { ...served(turnReply(request), request.model), usage: undefined }
          : answeredBy({})(request),
      )
      await earlier(h)

      await h.run(['measure', '--confirm-spend'])

      const models = modelsOf(h)
      expect(models['model-b']!.requests.map((r) => r.estimatedInputTokens)).toEqual([2222])
      expect(models['model-a']!.requests).toHaveLength(TURNS_PER_MODEL)
    })

    it("says each model's cache result from its own turns", async () => {
      // model-a reads the cache after its first turn; model-b never does.
      const h = harness((request) =>
        isGrader(request)
          ? graderReply(GOOD_GRADE)
          : turnReply(request, {
              ...USAGE,
              cacheReadTokens: request.model === 'model-a' ? 600 : 0,
            }),
      )

      expect(await h.run(['measure', '--confirm-spend'])).toBe(EXIT_OK)

      expect(h.output()).toMatch(/^Prefix cached on model-a \(.*\): yes /m)
      expect(h.output()).toMatch(/^Prefix cached on model-b \(.*\): no /m)
    })

    it('lifts a recorded failure of a sweep model that is not the measured one', async () => {
      const h = harness(answeredBy({}))
      await earlier(h, {
        ...EARLIER,
        probe: { failures: [{ model: 'model-b', reason: 'old failure' }], verified: ['model-a'] },
      })

      expect(await h.run(['measure', '--confirm-spend'])).toBe(EXIT_OK)

      expect(measurementOf(h).probe).toEqual({
        failures: [],
        verified: ['model-a', 'model-b', 'grader'],
      })
    })

    it('lifts a recorded failure of the grader once a clean full measure checked it', async () => {
      const h = harness(answeredBy({}))
      await earlier(h, {
        ...EARLIER,
        probe: { failures: [{ model: 'grader', reason: 'old failure' }], verified: ['model-a'] },
      })

      expect(await h.run(['measure', '--confirm-spend'])).toBe(EXIT_OK)

      expect(measurementOf(h).probe).toEqual({
        failures: [],
        verified: ['model-a', 'model-b', 'grader'],
      })
    })

    it('says a model with no turn usage is not measured, and prints no $NaN', async () => {
      const h = harness((request) =>
        request.model === 'model-b'
          ? { ...served(turnReply(request), request.model), usage: undefined }
          : answeredBy({})(request),
      )

      await h.run(['measure', '--confirm-spend'])

      expect(h.output()).toContain('model-b: not measured, so not in the expected spend')
      expect(h.output()).not.toContain('NaN')
    })

    it('measures the --model model too when it is not a sweep model', async () => {
      const h = harness(answeredBy({}))

      expect(
        await h.run(['measure', '--confirm-spend', '--models', 'model-b', '--model', 'model-a']),
      ).toBe(EXIT_OK)

      const turnModels = h.sent
        .filter((request) => !isGrader(request))
        .map((request) => request.model)
      expect(turnModels).toEqual([
        ...Array<string>(TURNS_PER_MODEL).fill('model-a'),
        ...Array<string>(TURNS_PER_MODEL).fill('model-b'),
      ])
      expect(h.output()).toMatch(/^Prefix cached on model-a /m)
    })
  })

  describe('a recorded failure stops smoke and sweep before anything else', () => {
    function withFailure(
      h: Harness,
      failures: { model: string; reason: string }[],
      verified: string[] = [],
    ): void {
      mkdirSync(h.results, { recursive: true })
      writeFileSync(
        path.join(h.results, 'measurement.json'),
        JSON.stringify({
          version: 1,
          models: {
            'model-a': {
              prefixCachedOnSecondRequest: false,
              requests: [{ estimatedInputTokens: 4000, inputTokens: 400, outputTokens: 20 }],
            },
          },
          probe: { failures, verified },
        }),
      )
    }

    it.each(['smoke', 'sweep'])('%s is refused with exit 3, dry or confirmed', async (mode) => {
      const h = harness()
      withFailure(h, [{ model: 'model-b', reason: 'model mismatch' }])

      expect(await h.run([mode], ROOMY)).toBe(EXIT_STOP)
      expect(await h.run([mode, '--confirm-spend'], ROOMY)).toBe(EXIT_STOP)

      expect(h.output()).toContain('model-b')
      expect(h.sent).toEqual([])
      expect(h.keysGiven).toEqual([])
    })

    it('applies to a named --measurement file', async () => {
      const h = harness()
      withFailure(h, [{ model: 'model-b', reason: 'model mismatch' }])
      const file = path.join(h.results, 'measurement.json')
      const other = harness()

      expect(await other.run(['sweep', '--measurement', file], ROOMY)).toBe(EXIT_STOP)
    })

    it.each(['smoke', 'sweep'])(
      '%s is refused before any key is read unless every paid model is verified',
      async (mode) => {
        const none = harness()
        expect(await none.run([mode, '--confirm-spend'], { ...ROOMY, unverified: true })).toBe(
          EXIT_STOP,
        )
        expect(none.output()).toContain('model-a, model-b, grader')
        expect(none.output()).toContain('Run measure first')
        expect(none.keysGiven).toEqual([])
        expect(none.sent).toEqual([])

        const old = harness()
        withFailure(old, [])
        const file = path.join(old.results, 'measurement.json')
        const body = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>
        delete body.probe
        writeFileSync(file, JSON.stringify(body))
        expect(await old.run([mode, '--confirm-spend'], ROOMY)).toBe(EXIT_STOP)
        expect(old.keysGiven).toEqual([])

        const passed = harness()
        withFailure(passed, [], ['model-a', 'model-b', 'grader'])
        expect(await passed.run([mode], ROOMY)).toBe(EXIT_OK)
        expect(passed.output()).not.toContain('Would refuse:')
      },
    )

    it.each(['smoke', 'sweep'])(
      'a dry %s without verification still plans, and says Would refuse',
      async (mode) => {
        const h = harness()

        expect(await h.run([mode], { ...ROOMY, unverified: true })).toBe(EXIT_OK)

        expect(h.output()).toMatch(/Would refuse: .*model-a, model-b, grader/)
        expect(h.sent).toEqual([])
      },
    )

    it('refuses a sweep model that a measure on another model never checked', async () => {
      const h = harness(answeredBy({}))

      expect(await h.run(['measure', '--confirm-spend', '--models', 'model-a'])).toBe(EXIT_OK)
      const sentBefore = h.sent.length
      expect(
        await h.run(['sweep', '--confirm-spend', '--models', 'model-a,model-b'], {
          ...ROOMY,
          unverified: true,
        }),
      ).toBe(EXIT_STOP)

      expect(h.output()).toMatch(/Refused: model-b has not been verified/)
      expect(h.sent).toHaveLength(sentBefore)
      expect(h.keysGiven).toHaveLength(1)
    })

    it('refuses when the grader is the one model unverified', async () => {
      const h = harness()
      withFailure(h, [], ['model-a', 'model-b'])

      expect(await h.run(['sweep', '--confirm-spend'], ROOMY)).toBe(EXIT_STOP)

      expect(h.output()).toMatch(/Refused: grader has not been verified/)
      expect(h.keysGiven).toEqual([])
    })

    describe('grade is gated on the grader alone', () => {
      /** A harness whose results directory holds the recorded turns a grade reads. */
      async function sweptHarness(): Promise<Harness> {
        const h = harness()
        await h.run(['sweep', '--confirm-spend'])
        h.sent.length = 0
        h.keysGiven.length = 0
        return h
      }

      it('is refused with exit 3 before any key, dry or confirmed, on a recorded failure', async () => {
        const h = await sweptHarness()
        withFailure(h, [{ model: 'model-b', reason: 'model mismatch' }], ['model-a', 'grader'])

        expect(await h.run(['grade'])).toBe(EXIT_STOP)
        expect(await h.run(['grade', '--confirm-spend'])).toBe(EXIT_STOP)

        expect(h.output()).toContain('Refused: the measurement names model-b (model mismatch)')
        expect(h.keysGiven).toEqual([])
        expect(h.sent).toEqual([])
      })

      it('is refused with exit 3 before any key when the grader is not verified', async () => {
        const h = await sweptHarness()
        withFailure(h, [], ['model-a', 'model-b'])

        expect(await h.run(['grade', '--confirm-spend'])).toBe(EXIT_STOP)

        expect(h.output()).toMatch(/Refused: grader has not been verified by measure/)
        expect(h.output()).toContain('Run measure first')
        expect(h.keysGiven).toEqual([])
        expect(h.sent).toEqual([])
      })

      it('says Would refuse on a dry grade with no verification, and still plans', async () => {
        const h = await sweptHarness()

        expect(await h.run(['grade'], { unverified: true })).toBe(EXIT_OK)

        expect(h.output()).toMatch(
          /^Would refuse: grader not verified by measure; run measure first/m,
        )
        expect(h.output()).toContain('Planned requests:')
        expect(h.sent).toEqual([])
      })

      it('needs only the grader verified: a sweep model left unverified does not stop it', async () => {
        const h = await sweptHarness()
        const file = path.join(h.results, 'measurement.json')
        mkdirSync(h.results, { recursive: true })
        writeFileSync(
          file,
          JSON.stringify({ version: 1, models: {}, probe: { failures: [], verified: ['grader'] } }),
        )

        expect(await h.run(['grade', '--confirm-spend'])).toBe(EXIT_OK)

        expect(h.output()).not.toMatch(/Would refuse|Refused/)
        expect(h.keysGiven.length).toBeGreaterThan(0)
      })
    })

    describe('the request prefix fingerprint', () => {
      function withFingerprint(h: Harness, requestFingerprint: string | undefined): void {
        mkdirSync(h.results, { recursive: true })
        writeFileSync(
          path.join(h.results, 'measurement.json'),
          JSON.stringify({
            version: 1,
            models: {},
            ...(requestFingerprint === undefined ? {} : { requestFingerprint }),
            probe: { failures: [], verified: ['model-a', 'model-b', 'grader'] },
          }),
        )
      }

      it('is recorded by measure', async () => {
        const h = harness(answeredBy({}))

        expect(await h.run(['measure', '--confirm-spend'])).toBe(EXIT_OK)

        const written = JSON.parse(
          readFileSync(path.join(h.results, 'measurement.json'), 'utf8'),
        ) as { requestFingerprint?: string }
        expect(written.requestFingerprint).toBe(await requestPrefixFingerprint())
      })

      it.each(['smoke', 'sweep'])(
        'refuses a %s, dry or confirmed, on a measurement of another request shape',
        async (mode) => {
          const h = harness()
          withFingerprint(h, 'f'.repeat(64))

          expect(await h.run([mode], ROOMY)).toBe(EXIT_STOP)
          expect(await h.run([mode, '--confirm-spend'], ROOMY)).toBe(EXIT_STOP)

          expect(h.output()).toMatch(/Refused: the measurement was taken on another request shape/)
          expect(h.output()).toContain('Run measure again')
          expect(h.keysGiven).toEqual([])
          expect(h.sent).toEqual([])
        },
      )

      it('lets a matching fingerprint through without a word', async () => {
        const h = harness()
        withFingerprint(h, await requestPrefixFingerprint())

        expect(await h.run(['sweep'], ROOMY)).toBe(EXIT_OK)

        expect(h.output()).not.toMatch(/another request shape|no request fingerprint/)
      })

      describe('a partial re-measure', () => {
        const REQUEST = { estimatedInputTokens: 4000, inputTokens: 400, outputTokens: 20 }

        /** A file that sized and verified both models and the grader, on the given shape. */
        function bothModels(h: Harness, requestFingerprint: string | undefined): void {
          mkdirSync(h.results, { recursive: true })
          writeFileSync(
            path.join(h.results, 'measurement.json'),
            JSON.stringify({
              version: 1,
              ...(requestFingerprint === undefined ? {} : { requestFingerprint }),
              models: {
                'model-a': { prefixCachedOnSecondRequest: false, requests: [REQUEST] },
                'model-b': { prefixCachedOnSecondRequest: false, requests: [REQUEST] },
              },
              graders: { grader: { ...REQUEST, inputTokens: 40, outputTokens: 10 } },
              probe: {
                failures: [{ model: 'model-b', reason: 'model mismatch' }],
                verified: ['model-b', 'other-grader'],
              },
            }),
          )
        }

        function written(h: Harness): {
          models: Record<string, unknown>
          graders: Record<string, unknown>
          probe: { failures: { model: string }[]; verified: string[] }
        } {
          return JSON.parse(readFileSync(path.join(h.results, 'measurement.json'), 'utf8'))
        }

        it.each([
          ['another request shape', 'f'.repeat(64)],
          ['no recorded request shape', undefined],
        ])('drops what %s measured of the models it did not check', async (_name, recorded) => {
          const h = harness(answeredBy({}))
          bothModels(h, recorded)

          expect(await h.run(['measure', '--confirm-spend', '--models', 'model-a'])).toBe(EXIT_OK)

          const file = written(h)
          expect(Object.keys(file.models)).toEqual(['model-a'])
          expect(Object.keys(file.graders)).toEqual(['grader'])
          expect(file.probe.verified).toEqual(['model-a', 'grader'])
          expect(file.probe.failures.map(({ model }) => model)).toEqual(['model-b'])
        })

        it('leaves a following sweep over both models refusing the one it never checked', async () => {
          const h = harness(answeredBy({}))
          bothModels(h, 'f'.repeat(64))
          // The failure is what a re-measure of model-b would clear; here it is not the point.
          expect(await h.run(['measure', '--confirm-spend', '--models', 'model-a'])).toBe(EXIT_OK)
          const body = written(h)
          body.probe.failures = []
          writeFileSync(path.join(h.results, 'measurement.json'), JSON.stringify(body))
          const sentBefore = h.sent.length

          expect(
            await h.run(['sweep', '--confirm-spend', '--models', 'model-a,model-b'], ROOMY),
          ).toBe(EXIT_STOP)

          expect(h.output()).toMatch(/Refused: model-b has not been verified/)
          expect(h.sent).toHaveLength(sentBefore)
        })

        it('keeps what a matching request shape measured of the others', async () => {
          const h = harness(answeredBy({}))
          bothModels(h, await requestPrefixFingerprint())

          expect(await h.run(['measure', '--confirm-spend', '--models', 'model-a'])).toBe(EXIT_OK)

          const file = written(h)
          expect(Object.keys(file.models).sort()).toEqual(['model-a', 'model-b'])
          expect(file.graders).toHaveProperty('grader')
          expect(file.probe.verified).toEqual(['model-b', 'other-grader', 'model-a', 'grader'])
        })
      })

      it('warns, and goes on, for a measurement file written before fingerprints', async () => {
        const h = harness()
        withFingerprint(h, undefined)

        expect(await h.run(['sweep'], ROOMY)).toBe(EXIT_OK)

        expect(h.output()).toMatch(/Warning: the measurement records no request fingerprint/)
      })
    })

    it('keeps the graders of a models-free file and prints no sizing from it', async () => {
      const h = harness()
      mkdirSync(h.results, { recursive: true })
      writeFileSync(
        path.join(h.results, 'measurement.json'),
        JSON.stringify({
          version: 1,
          models: {},
          probe: { failures: [], verified: ['model-a', 'model-b', 'grader'] },
        }),
      )

      expect(await h.run(['sweep'], ROOMY)).toBe(EXIT_OK)

      expect(h.output()).not.toContain('Measured total')
      expect(h.output()).not.toContain('Sweep fit:')
    })

    it('a mixed set where one answered reply names no model fails the check', async () => {
      let call = 0
      const h = harness((request) => {
        call += 1
        const reply = isGrader(request) ? graderReply(GOOD_GRADE) : turnReply(request)
        return call === 2 && !isGrader(request) ? { ...reply, servedModel: undefined } : reply
      })

      expect(await h.run(['measure', '--confirm-spend'])).toBe(EXIT_STOP)

      expect(measurementOf(h).probe!.failures.map((failure) => failure.model)).toContain('model-a')
    })
  })
})
