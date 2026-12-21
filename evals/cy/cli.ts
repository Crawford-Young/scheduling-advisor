import {
  appendFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import { parseArgs } from 'node:util'
import { z } from 'zod'
import { loadCases, type EvalCase } from './case-schema'
import {
  API_KEY_ENV,
  EVAL_CONFIG,
  SMOKE_CASES,
  evalConfigSchema,
  redactKey,
  requirePrices,
  type EvalConfig,
} from './config'
import {
  buildGraderRequest,
  parseGrade,
  runDeterministicChecks,
  toolArgsValid,
  responseOutcome,
  servedModelMatches,
  type TurnOutcome,
} from './grading'
import {
  openLedger,
  priceUsage,
  readLedger,
  REASON_WRITE_FAILED,
  type LedgerBlock,
  type LedgerEntry,
  type LedgerOptions,
  type LedgerView,
  type SpendLedger,
  worstCaseMicroUsd,
} from './ledger'
import { KEY_CHECK_MODE, runKeyCheck } from './key-check'
import { PROBE_MODE, runProbe } from './probe'
import { checkLine, checkSummaryLines, type CheckLine } from './check-summary'
import {
  NULL_REPLY,
  oracleReply,
  pickSmokeCases,
  smokeFailures,
  type SmokeSetResult,
} from './oracle'
import { buildEvalRequest, requestPrefixFingerprint, type ModelRequest } from './request'
import {
  meanInterval,
  newcombeDifference,
  verdict,
  welchDifference,
  wilsonInterval,
  type Interval,
  type PassCount,
  type Verdict,
} from './stats'
import {
  runTasks,
  type EvalClient,
  type EvalTask,
  type ModelResponse,
  type TaskRecord,
} from './runner'

/**
 * The command line of the Cy eval: `measure`, `sweep` and `grade`, and the way
 * in to `probe` and `key-check`, which live in their own modules. `main` takes
 * everything it touches as arguments (argv, environment, output, the client
 * factory), so tests drive it with a fake client; `run.mjs` is the only place
 * that wires the real ones.
 */

export const EXIT_OK = 0
/** Refused before sending anything, or stopped by the runner's circuit breaker. */
export const EXIT_REFUSED = 1
/** The spend cap was reached, or a request was billed above its reservation. */
export const EXIT_CAP_REACHED = 2
/** The smoke run's verdict is STOP, or `measure` found a served-model failure: the runner stops here and reports. */
export const EXIT_SMOKE_STOP = 3
/** Ended by SIGINT or SIGTERM while requests were in flight. */
export const EXIT_INTERRUPTED = 130

const MODES = ['measure', 'smoke', 'sweep', 'grade'] as const
type Mode = (typeof MODES)[number]

/** Enough to see one cache write and whether the requests after it read the cache. */
const MEASURE_REQUESTS = 4
/** The provider SDK sends every request, key included, to this host when it is set. */
const BASE_URL_ENV = 'ANTHROPIC_BASE_URL'
const PLAIN_DECIMAL = /^\d+(\.\d+)?$/
const USD_DECIMALS = 4
const MICRO_PER_USD = 1_000_000
const LEDGER_FILE = 'ledger.json'
/** A git checkout's marker: a directory in a main checkout, a file in a worktree. */
const GIT_ENTRY = '.git'
const MEASURE_FILE = 'measure.jsonl'
const TURNS_FILE = 'turns.jsonl'
const CHECKS_FILE = 'checks.jsonl'
const GRADES_FILE = 'grades.jsonl'
const SMOKE_FILE = 'smoke.jsonl'
const MEASUREMENT_FILE = 'measurement.json'
const MEASUREMENT_VERSION = 1
/** The stated margin over the measured p95 that a case's hold is sized at; a request is always reserved at its full worst case. */
const MEASURED_MARGIN = 1.5
/** Files only a spending run writes: with one present, a missing ledger is refused. */
const SPEND_RECORD_FILES = [TURNS_FILE, MEASURE_FILE, GRADES_FILE, SMOKE_FILE] as const
const STOP_SIGNALS = ['SIGINT', 'SIGTERM'] as const
/** A fit verdict carries what it assumes: the margin covers bills at their plan, not every failure. */
const FITS_VERDICT =
  'fits (assumes every bill at or under its plan; a provider failure is charged its full worst case and can stop a case early, never past the cap)'
/** Bytes one reply token is taken to cover when the grading of a reply not yet written is reserved. */
const REPLY_BYTES_PER_TOKEN = 4
/** A turn before its reply exists: what the grading reserve is sized from. */
const EMPTY_REPLY: ModelResponse = {
  text: '',
  toolCalls: [],
  finishReason: 'stop',
  rawFinishReason: undefined,
  usage: undefined,
}

/** The part of the Node process the CLI uses: its id for the lock, and its stop signals. */
export interface ProcessHooks {
  readonly pid: number
  once(signal: (typeof STOP_SIGNALS)[number], handler: () => void): unknown
  off(signal: (typeof STOP_SIGNALS)[number], handler: () => void): unknown
  exit(code: number): unknown
}

const USAGE = `Usage: just cy-eval <measure|smoke|sweep|grade|${PROBE_MODE}> [flags]
       just cy-eval ${KEY_CHECK_MODE} <dir>

  measure  ${MEASURE_REQUESTS} requests with the same prefix on every sweep model, then one grader request: usage, whether each model's prefix cached, the served model of every arm and of the grader (STOP, exit ${EXIT_SMOKE_STOP}, on a failure), the sweep forecast
  smoke    up to ${SMOKE_CASES} cases graded with an oracle reply and with an empty one, no model turns: PASS, or STOP (exit ${EXIT_SMOKE_STOP})
  sweep    every case x repeat x model, one JSONL record per turn; a re-run resumes
  grade    deterministic checks on the recorded turns (no model), then the rubric grader
  ${PROBE_MODE}    one request with a credential that is not a key: does the harness reach the API from here? No flags, no spend
  ${KEY_CHECK_MODE} <dir>  is the key, or its first characters, in any file under <dir>? File names and a count only; sends nothing

  --confirm-spend      send requests; without it the run is a dry run that prints the plan
  --cases <dir>        case files (default: the synthetic fixtures)
  --results <dir>      ledger and records; with --confirm-spend it must be outside the repository
                       (default: evals/cy/results, so a dry run only)
  --model <id>         the model measured by measure
  --models <a,b>       the models swept by sweep and estimated by measure
  --repeats <n>        runs per case and model
  --concurrency <n>    requests in flight at once (sweep, grade)
  --cap-usd <n>        a spend cap below the configured one; it can never raise it
  --raise-cap          raise the cap stored in --results to the configured one, once (owner approval
                       first); not with --cap-usd; a dry run only says what it would do
  --measurement <file> the measurement a sweep sizes its holds from (default: measurement.json in --results)
  --cases-planned <n>  the number of cases measure forecasts for (default: the cases found)

The API key is read from ${API_KEY_ENV} in the environment, and from no other variable: with --confirm-spend to send, and by ${KEY_CHECK_MODE} to search for it.`

export interface CliDeps {
  /** Arguments after the script name. */
  readonly argv: readonly string[]
  readonly env: Readonly<Record<string, string | undefined>>
  readonly out: (line: string) => void
  /**
   * Called once, and only after every refusal check has passed: with the key
   * read from `API_KEY_ENV`, or by `probe` with its credential that is not one.
   */
  readonly createClient: (apiKey: string) => EvalClient
  /** The `evals/cy` directory: fixtures, rubric and the default results directory. */
  readonly evalDir: string
  readonly proc: ProcessHooks
  readonly config?: EvalConfig
}

interface Options {
  readonly mode: Mode
  readonly confirmSpend: boolean
  readonly casesDir: string
  readonly resultsDir: string
  readonly measureModel: string
  readonly sweepModels: readonly string[]
  readonly repeats: number
  readonly concurrency: number
  readonly capUsd: number
  readonly raiseCap: boolean
  readonly measurementFile: string | undefined
  readonly casesPlanned: number | undefined
}

const tokenCount = z.number().int().nonnegative()

/** The token counts one measured request reported. */
const measuredUsageSchema = z.object({
  inputTokens: tokenCount,
  cacheWriteTokens: tokenCount.default(0),
  cacheReadTokens: tokenCount.default(0),
  outputTokens: tokenCount,
})

/** A measured turn request: its usage beside the byte-based estimate it was reserved at. */
const measuredRequestSchema = measuredUsageSchema.extend({
  estimatedInputTokens: z.number().int().positive(),
})

/** What `measure` saw, per model: the file a later sweep sizes its holds from. */
const measurementSchema = z.object({
  version: z.literal(MEASUREMENT_VERSION),
  /** Fingerprint of the request prefix (system prompt, tools) the run that wrote this file sent; absent in older files. */
  requestFingerprint: z.string().optional(),
  models: z.record(
    z.string(),
    z.object({
      /** Whether the second request read the stable prefix from the cache. */
      prefixCachedOnSecondRequest: z.boolean(),
      requests: z.array(measuredRequestSchema).min(1),
    }),
  ),
  /** Per grader model, the one grader call `measure` sent: what the grading reserve is sized from. */
  graders: z.record(z.string(), measuredUsageSchema).optional(),
  /** What the served-model check of the run that wrote this file found; absent in older files. */
  probe: z
    .object({
      failures: z.array(z.object({ model: z.string(), reason: z.string() })),
      /** Models whose served model the run verified; absent in older files, so none is verified. */
      verified: z.array(z.string()).optional(),
    })
    .optional(),
})

type Measurement = z.infer<typeof measurementSchema>

/** One line of `turns.jsonl`. A turn with no `finishReason` failed and is retried on resume. */
const turnLineSchema = z.object({
  key: z.string(),
  model: z.string(),
  caseId: z.string(),
  repeat: z.number(),
  text: z.string().optional(),
  toolCalls: z.array(z.object({ name: z.string(), args: z.unknown() })).optional(),
  finishReason: z.string().optional(),
  rawFinishReason: z.string().optional(),
  /** What the response body named; absent when it named none. */
  servedModel: z.string().optional(),
})

type TurnLine = z.infer<typeof turnLineSchema>

/** The four rubric scores of a graded turn; its judge score is their mean. */
const rubricScoresSchema = z.object({
  grounded: z.number(),
  responsive: z.number(),
  concise: z.number(),
  protocol: z.number(),
})

/** One line of `grades.jsonl`, as far as a resume and the summary need it. */
const gradeLineSchema = z.object({
  key: z.string(),
  status: z.enum(['graded', 'unparseable', 'failed']),
  graderModel: z.string().optional(),
  /** What the grader's response body named; absent when it named none. */
  graderServedModel: z.string().optional(),
  /** How the grader's reply ended; absent on a failed call and on lines written before it was recorded. */
  finishReason: z.string().optional(),
  rawFinishReason: z.string().optional(),
  grade: rubricScoresSchema.optional(),
})

type GradeLine = z.infer<typeof gradeLineSchema>

/** What a sweep sets aside for one case before it sends any of it, in micro-dollars. */
interface BlockPlan {
  /** Every unsent request of the case with its retries, at the reservation in force. */
  readonly turnsMicro: number
  /** Grading every turn of the case once, at the grading reservation in force. */
  readonly gradingMicro: number
  /** The same for replies that run to the full output ceiling: printed, never held. */
  readonly worstGradingMicro: number
  /** Left free for the requests in flight, each of which may be billed up to its full worst case. */
  readonly marginMicro: number
}

/** What a mode will send and what it does with each answer. */
interface ModePlan {
  readonly tasks: readonly EvalTask[]
  /** Every model whose price the mode needs. */
  readonly models: readonly string[]
  readonly concurrency: number
  /** A sweep's cases: each is held whole before its first request. */
  readonly blocks?: ReadonlyMap<string, BlockPlan>
  /** Writes what the mode derives without a model; called only in a spending run, under the lock. */
  readonly prepare: () => void
  readonly onRecord: (record: TaskRecord) => void | Promise<void>
  readonly report: (records: readonly TaskRecord[], ledger: SpendLedger) => Promise<string[]>
  /** The exit code of a run that sent everything it planned, once `report` has run; EXIT_OK when absent. */
  readonly exitCode?: () => number
}

interface RunContext {
  readonly options: Options
  readonly config: EvalConfig
  readonly cases: readonly EvalCase[]
  readonly rubric: string
  /** Null until `measure` has run in the results directory, or a file is named, and while that file measured no model. */
  readonly measurement: Measurement | null
  /** The served-model failures the measurement file records, measured model or not. */
  readonly probeFailures: readonly ServedModelFailure[]
  /** The models the measurement file records as verified; none without a file or a probe field. */
  readonly probeVerified: readonly string[]
  /** The parsed file as written, kept apart from the sizing measurement so graders and probe survive. */
  readonly rawMeasurement: Measurement | null
  readonly out: (line: string) => void
  /** Appends one JSON line to a file in the results directory. */
  readonly append: (file: string, value: unknown) => void
}

function usd(amount: number): string {
  return `$${amount.toFixed(USD_DECIMALS)}`
}

function microUsd(amount: number): string {
  return usd(amount / MICRO_PER_USD)
}

/** How a person lifts a block; the code never does. */
function unblockHint(ledgerPath: string, writeFailed: boolean): string {
  const first = writeFailed
    ? 'compare the ledger with the usage the provider reports for the key first'
    : 'fix the input estimate first'
  return `${first}, then remove the "blocked" key from ${ledgerPath} by hand, or use a new results directory. See docs/agents/cy-eval.md.`
}

/** Why a blocked results directory is refused, with the bill that blocked it when the ledger still holds it. */
function blockedMessage(
  { reason, entryId }: LedgerBlock,
  entries: readonly LedgerEntry[],
  resultsDir: string,
  ledgerPath: string,
): string {
  const entry = entries.find((candidate) => candidate.id === entryId)
  const cause =
    entry?.reservedMicroUsd === undefined
      ? `${reason} (ledger entry ${entryId})`
      : `${entry.label} (ledger entry ${entryId}) was billed ${microUsd(entry.costMicroUsd)}, above its reservation of ${microUsd(entry.reservedMicroUsd)}, in an earlier run, so the input estimate is not an upper bound`
  return `${resultsDir} is blocked: ${cause}. Nothing is reserved here until a person removes the block: ${unblockHint(ledgerPath, reason === REASON_WRITE_FAILED)}`
}

/**
 * A numeric flag, read strictly: plain decimal digits with an optional
 * fraction. `Number()` alone would also take hex, exponents, signs, blanks and
 * the empty string (as 0), none of which a spend cap should be typed as.
 */
function numberFlag(
  name: string,
  raw: string | undefined,
  fallback: number,
  schema: z.ZodType,
): number {
  if (raw === undefined) return fallback
  const value = Number(raw)
  if (!PLAIN_DECIMAL.test(raw) || !schema.safeParse(value).success) {
    throw new Error(`--${name}: "${raw}" is not valid`)
  }
  return value
}

/** Where a write under `dir` would land: links resolved along the part of it that exists. */
function realTarget(dir: string): string {
  const resolved = path.resolve(dir)
  // The filesystem root always exists, so the walk up ends.
  return existsSync(resolved)
    ? realpathSync(resolved)
    : path.join(realTarget(path.dirname(resolved)), path.basename(resolved))
}

/** True when `dir` is `root` or lies under it, links followed. */
function isInside(dir: string, root: string): boolean {
  const relative = path.relative(realTarget(root), realTarget(dir))
  return !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`)
}

/** Every directory from `dir` up to the root, links resolved, that holds a `.git` entry (a directory, or a worktree's file). */
function checkoutsAbove(dir: string): string[] {
  const found: string[] = []
  for (let at = realTarget(dir); ; at = path.dirname(at)) {
    if (lstatSync(path.join(at, GIT_ENTRY), { throwIfNoEntry: false })) found.push(at)
    if (path.dirname(at) === at) return found
  }
}

/**
 * Every checkout a spending run must keep out of: the repository two levels above
 * `evalDir`, every checkout above `evalDir`, and every checkout at or above the results
 * target itself, so no checkout of any repository can receive the ledger or records.
 */
function checkoutRoots(evalDir: string, resultsDir: string): string[] {
  return [
    path.resolve(evalDir, '..', '..'),
    ...checkoutsAbove(evalDir),
    ...checkoutsAbove(resultsDir),
  ]
}

function parseOptions(deps: CliDeps, config: EvalConfig): Options | null {
  const { values, positionals } = parseArgs({
    args: [...deps.argv],
    allowPositionals: true,
    options: {
      help: { type: 'boolean' },
      'confirm-spend': { type: 'boolean' },
      cases: { type: 'string' },
      results: { type: 'string' },
      model: { type: 'string' },
      models: { type: 'string' },
      repeats: { type: 'string' },
      concurrency: { type: 'string' },
      'cap-usd': { type: 'string' },
      'raise-cap': { type: 'boolean' },
      measurement: { type: 'string' },
      'cases-planned': { type: 'string' },
    },
  })
  if (values.help) return null
  const mode = MODES.find((name) => name === positionals[0])
  if (mode === undefined || positionals.length !== 1) {
    throw new Error(`expected one mode (${[...MODES, PROBE_MODE].join(', ')}); see --help`)
  }
  const { shape } = evalConfigSchema
  const capUsd = numberFlag('cap-usd', values['cap-usd'], config.capUsd, shape.capUsd)
  if (capUsd > config.capUsd) {
    throw new Error(
      `--cap-usd may only lower the configured cap of ${usd(config.capUsd)}, never raise it`,
    )
  }
  const raiseCap = values['raise-cap'] === true
  if (raiseCap && values['cap-usd'] !== undefined) {
    throw new Error(
      '--raise-cap cannot be given with --cap-usd: it raises the stored cap to the configured one',
    )
  }
  // A model named twice would be swept, and paid for, twice.
  const sweepModels = [
    ...new Set(
      values.models
        ? values.models
            .split(',')
            .map((model) => model.trim())
            .filter((model) => model !== '')
        : config.sweepModels,
    ),
  ]
  if (sweepModels.length === 0) throw new Error('--models names no model')
  const confirmSpend = values['confirm-spend'] === true
  const resultsDir = values.results ?? path.join(deps.evalDir, 'results')
  // The repository is public: a spending run never writes its ledger or records into it, into
  // a checkout that holds this one (a worktree nested inside the main checkout), or into any
  // other checkout, where a record could be committed by accident.
  const repoRoot = confirmSpend
    ? checkoutRoots(deps.evalDir, resultsDir).find((root) => isInside(resultsDir, root))
    : undefined
  if (repoRoot !== undefined) {
    throw new Error(
      `--results ${resultsDir} is inside the repository at ${repoRoot}: a spending run keeps its ledger and records outside it. Name a directory outside the repository with --results.`,
    )
  }
  return {
    mode,
    confirmSpend,
    casesDir: values.cases ?? path.join(deps.evalDir, 'fixtures'),
    resultsDir,
    measureModel: values.model ?? config.measureModel,
    sweepModels,
    repeats: numberFlag('repeats', values.repeats, config.repeats, shape.repeats),
    concurrency: numberFlag(
      'concurrency',
      values.concurrency,
      config.concurrency,
      shape.concurrency,
    ),
    capUsd,
    raiseCap,
    measurementFile: values.measurement,
    casesPlanned:
      values['cases-planned'] === undefined
        ? undefined
        : numberFlag('cases-planned', values['cases-planned'], 0, shape.repeats),
  }
}

/** The measurement in force: the named file, which must exist, else the one in the results directory, if any. */
function readMeasurement(options: Options): Measurement | null {
  const file = options.measurementFile ?? path.join(options.resultsDir, MEASUREMENT_FILE)
  if (options.measurementFile === undefined && !existsSync(file)) return null
  try {
    return measurementSchema.parse(JSON.parse(readFileSync(file, 'utf8')))
  } catch {
    throw new Error(`${file} is not a measurement file; run measure again or name another one`)
  }
}

/**
 * What a request on `model` is held at once a measurement exists (its
 * reservation stays its full worst case): the
 * largest measured output (the p95 of so few requests is the largest) and the
 * largest measured share of the input estimate, from that model's own measured
 * requests only. A model with none (an absent entry; the schema refuses an empty list) is null: it is held at its full worst case.
 */
function measuredBounds(
  measurement: Measurement,
  model: string,
): { outputTokens: number; inputShare: number } | null {
  const requests = measurement.models[model]?.requests
  if (requests === undefined) return null
  return {
    outputTokens: Math.ceil(
      Math.max(...requests.map((request) => request.outputTokens)) * MEASURED_MARGIN,
    ),
    inputShare:
      Math.max(
        ...requests.map(
          ({ inputTokens, cacheWriteTokens, cacheReadTokens, estimatedInputTokens }) =>
            (inputTokens + cacheWriteTokens + cacheReadTokens) / estimatedInputTokens,
        ),
      ) * MEASURED_MARGIN,
  }
}

/** The valid lines of a JSONL file. A line cut short by a crash is skipped, not trusted. */
function readJsonl<T>(file: string, schema: z.ZodType<T>): T[] {
  if (!existsSync(file)) return []
  return readFileSync(file, 'utf8')
    .split('\n')
    .flatMap((line) => {
      try {
        const parsed = schema.safeParse(JSON.parse(line))
        return parsed.success ? [parsed.data] : []
      } catch {
        return []
      }
    })
}

/** A task record as a flat JSON line: the task's meta, then what came back. */
function recordLine(record: TaskRecord, extra: Record<string, unknown>): Record<string, unknown> {
  return {
    key: record.key,
    model: record.model,
    ...record.meta,
    attempts: record.attempts,
    latencyMs: record.latencyMs,
    ...extra,
    usage: record.response?.usage,
    error: record.error,
  }
}

/**
 * How a grader reply ended: the SDK's finish reason and the provider's own stop
 * reason (`end_turn`, `max_tokens`, `refusal`). A failed call has neither.
 */
function stopReasonOf(record: TaskRecord): Pick<GradeLine, 'finishReason' | 'rawFinishReason'> {
  return {
    finishReason: record.response?.finishReason,
    rawFinishReason: record.response?.rawFinishReason,
  }
}

async function turnLine(record: TaskRecord): Promise<Record<string, unknown>> {
  const { response } = record
  if (response === undefined) return recordLine(record, {})
  const toolCalls = []
  for (const call of response.toolCalls) {
    toolCalls.push({ ...call, valid: await toolArgsValid(call) })
  }
  return recordLine(record, {
    text: response.text,
    toolCalls,
    finishReason: response.finishReason,
    rawFinishReason: response.rawFinishReason,
    servedModel: response.servedModel,
    outcome: responseOutcome(record.model, response),
  })
}

/** How many turns ended in each outcome, e.g. `4 answered, 2 truncated, 2 refused`. */
function outcomeCounts(outcomes: readonly TurnOutcome[], names: readonly TurnOutcome[]): string {
  return names
    .map((name) => `${outcomes.filter((outcome) => outcome === name).length} ${name}`)
    .join(', ')
}

function measureGraderKey(config: EvalConfig): string {
  return `measure:${config.graderModel}:grader`
}

/** The models `measure` sends the turns to: every sweep model, and the `--model` one when it is not swept. */
function measuredModels(options: Options): string[] {
  return [...new Set([options.measureModel, ...options.sweepModels])]
}

async function planMeasure(ctx: RunContext): Promise<ModePlan> {
  const { options, config, cases } = ctx
  const tasks: EvalTask[] = []
  let stop = false
  // The same turns on every model: each model's own answers size its holds and verify its served model.
  for (const model of measuredModels(options)) {
    for (let n = 1; n <= MEASURE_REQUESTS; n += 1) {
      // Different cases, one prefix: the system prompt and tools never vary by case.
      const evalCase = cases[(n - 1) % cases.length]!
      tasks.push({
        key: `measure:${model}:${n}`,
        meta: { caseId: evalCase.id, request: tasks.length + 1 },
        request: await buildEvalRequest(evalCase, model, config.maxOutputTokens),
      })
    }
  }
  // One grader call on a measured reply, with the real rubric: what the grading reserve is sized from.
  const unwritten = graderRequest(ctx, cases[0]!, EMPTY_REPLY)
  tasks.push({
    key: measureGraderKey(config),
    meta: { request: tasks.length + 1, role: 'grader' },
    // What a dry run prices: a reply that runs to the output ceiling.
    request: {
      ...unwritten,
      estimatedInputTokens:
        unwritten.estimatedInputTokens + config.maxOutputTokens * REPLY_BYTES_PER_TOKEN,
    },
    resolveRequest: (records) => {
      for (const { response, meta, model } of records) {
        if (response !== undefined && responseOutcome(model, response) === 'answered') {
          const evalCase = cases.find((candidate) => candidate.id === meta.caseId)!
          return graderRequest(ctx, evalCase, response)
        }
      }
      return null
    },
  })
  return {
    tasks,
    models: [...measuredModels(options), config.graderModel],
    // One at a time, so the first request can write the cache the others read.
    concurrency: 1,
    prepare: () => undefined,
    onRecord: async (record) => ctx.append(MEASURE_FILE, await turnLine(record)),
    report: async (records, ledger) =>
      measureReport(ctx, tasks, records, ledger, () => {
        stop = true
      }),
    exitCode: () => (stop ? EXIT_SMOKE_STOP : EXIT_OK),
  }
}

/** A file that only records a probe (no usage came back) sizes nothing. */
function measurementContext(
  measurement: Measurement | null,
): Pick<RunContext, 'measurement' | 'probeFailures' | 'probeVerified' | 'rawMeasurement'> {
  return {
    rawMeasurement: measurement,
    probeVerified: measurement?.probe?.verified ?? [],
    measurement:
      measurement !== null && Object.keys(measurement.models).length > 0 ? measurement : null,
    probeFailures: measurement?.probe?.failures ?? [],
  }
}

function minimumPrefix(config: EvalConfig, model: string): string {
  const minimum = config.minCacheablePrefixTokens[model]
  return minimum === undefined ? 'not recorded' : `${minimum} tokens`
}

interface ServedModelFailure {
  readonly model: string
  readonly reason: string
}

/**
 * Whether the model that answered is the one asked for: one line per model, and a failure for
 * each that has a mismatching record, or no answered response (a model never sent is not measured).
 */
function servedModelChecks(
  checks: readonly { readonly model: string; readonly records: readonly TaskRecord[] }[],
): { lines: string[]; failures: ServedModelFailure[]; verifiedModels: string[] } {
  const lines: string[] = []
  const failures: ServedModelFailure[] = []
  const verifiedModels: string[] = []
  for (const { model, records } of checks) {
    const outcomes = records.flatMap((record) =>
      record.response === undefined
        ? []
        : [
            {
              outcome: responseOutcome(model, record.response),
              served: record.response.servedModel,
            },
          ],
    )
    const mismatch = outcomes.find(({ outcome }) => outcome === 'model-mismatch')
    // Verified only when every answered reply names the model asked for.
    const answered = outcomes.filter(({ outcome }) => outcome === 'answered')
    const verified =
      answered.length > 0 && answered.every(({ served }) => served !== undefined)
        ? answered[0]
        : undefined
    let verdict: string
    let served: string
    if (mismatch !== undefined) {
      verdict = 'MISMATCH'
      served = mismatch.served!
      failures.push({ model, reason: `model mismatch (served ${served})` })
    } else if (verified !== undefined) {
      verdict = 'ok'
      served = verified.served!
      verifiedModels.push(model)
    } else {
      // An answer that named no model was not verified, so it cannot pass.
      verdict = outcomes.some(({ outcome }) => outcome === 'answered')
        ? 'no served model named'
        : records.length === 0
          ? 'not measured'
          : 'no answered response'
      served = 'none'
      failures.push({ model, reason: verdict })
    }
    lines.push(`Served model check: ${model}: requested ${model}, served ${served} (${verdict})`)
  }
  return { lines, failures, verifiedModels }
}

async function measureReport(
  ctx: RunContext,
  tasks: readonly EvalTask[],
  records: readonly TaskRecord[],
  ledger: LedgerView,
  stopRun: () => void,
): Promise<string[]> {
  const { options, config, cases } = ctx
  const { graderModel } = config
  const prices = requirePrices(config, [...options.sweepModels, options.measureModel, graderModel])
  const usageLine = (record: TaskRecord, name: string): string => {
    const usage = record.response?.usage
    const cost = usage ? priceUsage(prices[record.model]!, usage) : null
    if (usage === undefined || cost === null) {
      return `${name}: no usage reported (${record.error ?? 'charged its full reservation'})`
    }
    return `${name}: input ${usage.inputTokens}, cache write ${usage.cacheWriteTokens ?? 0}, cache read ${usage.cacheReadTokens ?? 0}, output ${usage.outputTokens}, finish ${record.response?.finishReason}, ${usd(cost)}, ${record.latencyMs} ms`
  }
  const graderRecord = records.find((record) => record.key === measureGraderKey(config))
  const turnRecords = records.filter((record) => record.meta.role === undefined)
  const lines = turnRecords.map((record, index) =>
    usageLine(record, `Request ${index + 1} (${record.model})`),
  )
  const armModels = measuredModels(options)
  const turnsOf = (model: string): TaskRecord[] =>
    turnRecords.filter((record) => record.model === model)
  const cachedOn = (model: string): boolean =>
    turnsOf(model)
      .slice(1)
      .some((record) => (record.response?.usage?.cacheReadTokens ?? 0) > 0)
  for (const model of armModels) {
    lines.push(
      `Prefix cached on ${model} (minimum cacheable prefix: ${minimumPrefix(config, model)}): ${cachedOn(model) ? 'yes (a request after the first read from the cache)' : 'no (no request after the first read from the cache)'}`,
    )
  }
  const graderUsage = measuredUsageSchema.safeParse(graderRecord?.response?.usage)
  if (graderRecord !== undefined) {
    lines.push(usageLine(graderRecord, `Grader request (${graderModel}, one measured reply)`))
  }
  if (graderUsage.success) {
    const cachedTokens = graderUsage.data.cacheWriteTokens + graderUsage.data.cacheReadTokens
    lines.push(
      `Rubric prefix cached on ${graderModel} (minimum cacheable prefix: ${minimumPrefix(config, graderModel)}): ${cachedTokens > 0 ? `yes (${cachedTokens} tokens written to or read from the cache)` : 'no (no cache write or read reported: a prefix below the minimum is billed as plain input on every grader call)'}`,
    )
  } else {
    lines.push(
      `Grader not measured (${graderRecord === undefined ? 'no measured turn was answered' : 'its request reported no usage'}): the grading reserve stays at its worst case.`,
    )
  }

  const {
    lines: checkLines,
    failures,
    verifiedModels,
  } = servedModelChecks([
    ...armModels.map((model) => ({
      model,
      records: records.filter((record) => record.model === model && record.meta.role !== 'grader'),
    })),
    { model: graderModel, records: graderRecord === undefined ? [] : [graderRecord] },
  ])
  lines.push(...checkLines)
  const stopLines: string[] = []
  if (failures.length > 0) {
    stopRun()
    stopLines.push(
      `STOP: ${failures.map(({ model, reason }) => `${model}: ${reason}`).join('; ')}. Stop and report: run no smoke and no sweep; the owner decides.`,
    )
  }

  // This run's result for the models it checked; a failure recorded for another model stays.
  const checked = new Set([...armModels, graderModel])
  // What an older file measured or verified carries over only when it was taken on this request
  // shape: on another (or an unrecorded) one it sizes and verifies nothing for the next run.
  const currentFingerprint = await requestPrefixFingerprint()
  const sameShape = ctx.rawMeasurement?.requestFingerprint === currentFingerprint
  const kept = sameShape ? ctx.rawMeasurement : null
  const probe = {
    failures: [...ctx.probeFailures.filter(({ model }) => !checked.has(model)), ...failures],
    verified: [
      ...(sameShape ? ctx.probeVerified.filter((model) => !checked.has(model)) : []),
      ...verifiedModels,
    ],
  }
  const requestsOf = (model: string): z.infer<typeof measuredRequestSchema>[] =>
    turnsOf(model).flatMap((record) => {
      const parsed = measuredRequestSchema.safeParse({
        ...record.response?.usage,
        estimatedInputTokens: tasks.find((task) => task.key === record.key)!.request
          .estimatedInputTokens,
      })
      return parsed.success ? [parsed.data] : []
    })
  // Each model is measured on its own turns; one with no usage keeps an earlier entry, if any.
  const ownRequests = new Map(armModels.map((model) => [model, requestsOf(model)]))
  const measuredNow = armModels.filter((model) => ownRequests.get(model)!.length > 0)
  const measurement: Measurement = {
    version: MEASUREMENT_VERSION,
    requestFingerprint: currentFingerprint,
    models: {
      ...kept?.models,
      ...Object.fromEntries(
        measuredNow.map((model) => [
          model,
          {
            prefixCachedOnSecondRequest: ownRequests
              .get(model)!
              .slice(1, 2)
              .some((request) => request.cacheReadTokens > 0),
            requests: ownRequests.get(model)!,
          },
        ]),
      ),
    },
    graders: {
      ...kept?.graders,
      ...(graderUsage.success ? { [graderModel]: graderUsage.data } : {}),
    },
    probe,
  }
  // Written even with no usage, so the probe result always stands over an older one: a file with
  // no measured model sizes nothing (`readMeasurement`), it only records the probe.
  writeFileSync(
    path.join(options.resultsDir, MEASUREMENT_FILE),
    `${JSON.stringify(measurement, null, 2)}\n`,
  )
  if (measuredNow.length === 0) {
    return [...lines, 'No usage was reported, so there is no estimate.', ...stopLines]
  }
  const casesPlanned = options.casesPlanned ?? cases.length
  const turnsPerModel = casesPlanned * options.repeats
  let measuredTotal = 0
  const perModel: string[] = []
  for (const model of options.sweepModels) {
    const costs = turnsOf(model)
      .flatMap((record) => (record.response?.usage ? [record.response.usage] : []))
      .map((usage) => priceUsage(prices[model]!, usage))
      .filter((cost) => cost !== null)
    if (costs.length === 0) {
      perModel.push(`  ${model}: not measured, so not in the expected spend`)
      continue
    }
    const perTurn = costs.reduce((sum, cost) => sum + cost, 0) / costs.length
    measuredTotal += perTurn * turnsPerModel
    perModel.push(
      `  ${model}: ${turnsPerModel} turns x ${usd(perTurn)} = ${usd(perTurn * turnsPerModel)}`,
    )
  }
  const calls = turnsPerModel * options.sweepModels.length
  let grading = 0
  if (graderUsage.success) {
    const perCall = priceUsage(prices[graderModel]!, graderUsage.data)!
    grading = perCall * calls
    perModel.push(
      `  grading by ${graderModel}: ${calls} call(s) x ${usd(perCall)} (the measured grader call) = ${usd(grading)}`,
    )
  } else {
    perModel.push(`  grading by ${graderModel}: not measured, so not in the expected spend`)
  }
  return [
    ...lines,
    `Forecast for ${casesPlanned} case(s) x ${options.sweepModels.length} model(s) x ${options.repeats} repeat(s) (the measured tokens at each model’s price; tokenizers and reply lengths differ by model):`,
    `  measured (model turns, from the usage above): ${usd(measuredTotal)}`,
    ...perModel,
    `Expected spend: ${usd(measuredTotal + grading)} (measured: the mean measured usage, every request sent once; the cap is checked against the measured total below, which is larger, not against this)`,
    ...(await sweepFitLines({ ...ctx, measurement }, ledger)),
    ...stopLines,
  ]
}

/** The turns the sweep shape asks of a case, and the ones no finished record exists for yet. */
interface CaseProgress {
  readonly evalCase: EvalCase
  readonly turns: readonly SweepTurn[]
  readonly pending: readonly SweepTurn[]
}

interface SweepTurn {
  readonly key: string
  readonly model: string
  readonly repeat: number
}

function caseProgress(ctx: RunContext): CaseProgress[] {
  const { options, cases } = ctx
  const done = new Set(
    readJsonl(path.join(options.resultsDir, TURNS_FILE), turnLineSchema)
      .filter((turn) => turn.finishReason !== undefined)
      .map((turn) => turn.key),
  )
  return cases.map((evalCase) => {
    const turns = options.sweepModels.flatMap((model) =>
      Array.from({ length: options.repeats }, (_, index) => ({
        key: `turn:${model}:${evalCase.id}:${index + 1}`,
        model,
        repeat: index + 1,
      })),
    )
    return { evalCase, turns, pending: turns.filter((turn) => !done.has(turn.key)) }
  })
}

/** A case counts only whole: with a model or a repeat missing it is dropped until a re-run completes it. */
function caseCounts(progress: readonly CaseProgress[]): string {
  const whole = progress.filter(({ pending }) => pending.length === 0).length
  const notStarted = progress.filter(({ pending, turns }) => pending.length === turns.length).length
  return `Cases: ${whole} whole (every model and repeat recorded), ${progress.length - whole - notStarted} incomplete (dropped from the checks and the grading until a re-run completes them), ${notStarted} not started.`
}

/**
 * The input and output tokens one request is planned at: the reservation in
 * force. Never above the full one, which is what the request may be billed.
 */
function reservationInForce(
  ctx: RunContext,
  request: ModelRequest,
): { inputTokens: number; outputTokens: number } {
  const full = { inputTokens: request.estimatedInputTokens, outputTokens: request.maxOutputTokens }
  const bounds = ctx.measurement === null ? null : measuredBounds(ctx.measurement, request.model)
  if (bounds === null) return full
  const { outputTokens, inputShare } = bounds
  return {
    inputTokens: Math.min(full.inputTokens, Math.ceil(full.inputTokens * inputShare)),
    outputTokens: Math.min(full.outputTokens, outputTokens),
  }
}

/** The longest reply, in tokens, a turn of `model` is planned at. */
function replyBound(ctx: RunContext, model: string): number {
  const { maxOutputTokens } = ctx.config
  const bounds = ctx.measurement === null ? null : measuredBounds(ctx.measurement, model)
  return bounds === null ? maxOutputTokens : Math.min(maxOutputTokens, bounds.outputTokens)
}

/** The measured grader call at the stated margin, in micro-dollars; null while this grader has not been measured. */
function measuredGraderMicro(ctx: RunContext): number | null {
  const { graderModel } = ctx.config
  const usage = ctx.measurement?.graders?.[graderModel]
  if (usage === undefined) return null
  const price = requirePrices(ctx.config, [graderModel])[graderModel]!
  return Math.ceil(Math.round(priceUsage(price, usage)! * MICRO_PER_USD) * MEASURED_MARGIN)
}

/**
 * What is held to grade one turn of this case, once: the measured grader call
 * x the margin when there is one, and never above the worst case of a grader
 * call for this case's prompt and a reply of `replyTokens`.
 */
function gradingHoldMicro(ctx: RunContext, evalCase: EvalCase, replyTokens: number): number {
  const worst = graderWorstMicro(ctx, evalCase, replyTokens)
  const measured = measuredGraderMicro(ctx)
  return measured === null ? worst : Math.min(worst, measured)
}

/** Worst case of one grader call for a turn of this case whose reply runs to `replyTokens`. */
function graderWorstMicro(ctx: RunContext, evalCase: EvalCase, replyTokens: number): number {
  const request = graderRequest(ctx, evalCase, EMPTY_REPLY)
  return worstCaseMicroUsd(
    requirePrices(ctx.config, [request.model])[request.model]!,
    request.estimatedInputTokens + replyTokens * REPLY_BYTES_PER_TOKEN,
    request.maxOutputTokens,
  )
}

async function planSweep(ctx: RunContext): Promise<ModePlan> {
  const { options, config } = ctx
  const models = [...options.sweepModels, config.graderModel]
  const prices = requirePrices(config, models)
  const progress = caseProgress(ctx)
  const begun = ({ pending, turns }: CaseProgress): boolean => pending.length < turns.length
  // A case a stopped run left incomplete is completed before a new one is started.
  const ordered = [...progress.filter(begun), ...progress.filter((entry) => !begun(entry))]
  const tasks: EvalTask[] = []
  const blocks = new Map<string, BlockPlan>()
  for (const { evalCase, pending } of ordered) {
    if (pending.length === 0) continue
    let turnsMicro = 0
    let gradingMicro = 0
    let worstGradingMicro = 0
    let excessMicro = 0
    for (const model of options.sweepModels) {
      const request = await buildEvalRequest(evalCase, model, config.maxOutputTokens)
      const inForce = reservationInForce(ctx, request)
      const price = prices[model]!
      const plannedMicroUsd = worstCaseMicroUsd(price, inForce.inputTokens, inForce.outputTokens)
      const hardMicro = worstCaseMicroUsd(
        price,
        request.estimatedInputTokens,
        request.maxOutputTokens,
      )
      excessMicro = Math.max(excessMicro, hardMicro - plannedMicroUsd)
      // One grader attempt per turn: a grader retry is paid from free budget, or not sent.
      gradingMicro += options.repeats * gradingHoldMicro(ctx, evalCase, inForce.outputTokens)
      worstGradingMicro +=
        options.repeats * graderWorstMicro(ctx, evalCase, request.maxOutputTokens)
      for (const turn of pending.filter((candidate) => candidate.model === model)) {
        // One attempt is held per turn: a retry is paid from free budget, or not sent.
        turnsMicro += plannedMicroUsd
        tasks.push({
          key: turn.key,
          meta: { caseId: evalCase.id, repeat: turn.repeat },
          request,
          block: evalCase.id,
          draw: {
            kind: 'turns',
            label: evalCase.id,
            plannedMicroUsd,
            firstAttemptOnly: true,
          },
        })
      }
    }
    blocks.set(evalCase.id, {
      turnsMicro,
      gradingMicro,
      worstGradingMicro,
      marginMicro: options.concurrency * excessMicro,
    })
  }
  return {
    tasks,
    models,
    concurrency: options.concurrency,
    blocks,
    prepare: () => undefined,
    onRecord: async (record) => ctx.append(TURNS_FILE, await turnLine(record)),
    report: async (records) => {
      const outcomes = records.flatMap((record) =>
        record.response ? [responseOutcome(record.model, record.response)] : [],
      )
      return [
        `Sweep: ${outcomes.length} turn(s) recorded, ${records.length - outcomes.length} failed.`,
        `Outcomes: ${outcomeCounts(outcomes, ['answered', 'truncated', 'refused', 'model-mismatch'])}.`,
        caseCounts(caseProgress(ctx)),
      ]
    },
  }
}

/** The ledger of the results directory, as both the read-only view and a spending run open it. */
function ledgerOptionsFor(
  options: Options,
  config: EvalConfig,
  models: readonly string[],
): LedgerOptions {
  return {
    capUsd: options.capUsd,
    prices: requirePrices(config, models),
    filePath: path.join(options.resultsDir, LEDGER_FILE),
    resultsFiles: SPEND_RECORD_FILES,
  }
}

/** The measured figures of a sweep forecast, in dollars. */
interface MeasuredForecast {
  readonly turns: number
  readonly grading: number
  /** Turns + grading: what the sweep sets aside. */
  readonly total: number
  /** The largest `marginMicro` of a case: what `holdBlock` wants beside the case's hold, in-flight excess included. */
  readonly margin: number
}

/** What a sweep of the shape asked for sets aside, in dollars, and whether that fits under the cap. */
interface SweepForecast {
  readonly worstTurns: number
  readonly worstGrading: number
  readonly worstTotal: number
  /** Undefined without a measurement. */
  readonly measured: MeasuredForecast | undefined
  /** The one verdict: `measure` prints it and a sweep is refused on it. Undefined without a measurement. */
  readonly fits: boolean | undefined
}

/**
 * The forecast of a planned sweep against a ledger. `measure` and `sweep` both
 * get their figures and the verdict here, so the two cannot disagree. Written
 * like the ledger's own check: anything but a proven fit does not fit.
 */
function sweepForecast(
  ctx: RunContext,
  plan: ModePlan,
  view: LedgerView,
  scale: number,
  /** What a smoke run before the sweep is forecast to spend: `measure` counts it, a sweep (run after it) does not. */
  smokeMicro = 0,
): SweepForecast {
  const attempts = 1 + ctx.config.maxRetries
  const blocks = [...plan.blocks!]
  /** What is not held for a case yet, summed, in whole micro-dollars (a scaled figure rounds up). */
  const unheldMicro = (pick: (block: BlockPlan) => number): number =>
    Math.ceil(
      blocks.reduce(
        (sum, [label, block]) => sum + Math.max(0, pick(block) - view.heldMicro('grading', label)),
        0,
      ) * scale,
    )
  const unheld = (pick: (block: BlockPlan) => number): number => unheldMicro(pick) / MICRO_PER_USD
  const worstTurns =
    plan.tasks.reduce(
      (sum, { request }) =>
        sum +
        attempts *
          view.worstCaseUsd(request.model, request.estimatedInputTokens, request.maxOutputTokens),
      0,
    ) * scale
  const worstGrading = unheld((block) => block.worstGradingMicro)
  let measured: SweepForecast['measured']
  let fits: boolean | undefined
  if (ctx.measurement) {
    const turnsMicro = Math.ceil(
      blocks.reduce((sum, [, block]) => sum + block.turnsMicro, 0) * scale,
    )
    const gradingMicro = unheldMicro((block) => block.gradingMicro)
    // Not scaled: it is sized by the requests in flight, not by the number of cases.
    const marginMicro = Math.max(0, ...blocks.map(([, block]) => block.marginMicro))
    measured = {
      turns: turnsMicro / MICRO_PER_USD,
      grading: gradingMicro / MICRO_PER_USD,
      total: (turnsMicro + gradingMicro) / MICRO_PER_USD,
      margin: marginMicro / MICRO_PER_USD,
    }
    // In whole micro-dollars, the ledger's own units. `holdBlock` asks for the margin less what the
    // requests in flight already reserved above their planned share, and at most `--concurrency`
    // requests are in flight, so with bills at or under plan every hold and every reservation of a
    // sweep that fits here fits under the cap. `reserve` alone sends, so no verdict lets one past it.
    fits =
      Math.round(view.spentUsd * MICRO_PER_USD) +
        Math.round(view.heldUsd * MICRO_PER_USD) +
        turnsMicro +
        gradingMicro +
        marginMicro +
        smokeMicro <=
      Math.round(view.capUsd * MICRO_PER_USD)
  }
  return {
    worstTurns,
    worstGrading,
    worstTotal: worstTurns + worstGrading,
    measured,
    fits,
  }
}

/** The forecast as printed: each line says whether it is a worst case or a measured figure. */
function forecastLines(ctx: RunContext, forecast: SweepForecast, view: LedgerView): string[] {
  const { config } = ctx
  const lines = [
    `Grading reserve: ${usd(forecast.worstGrading)} (worst case: one grader call per turn for a reply that runs to the output ceiling, held back case by case so every recorded turn can be graded under the same cap; ${usd(view.heldUsd)} already held)`,
    `Worst case total: ${usd(forecast.worstTotal)} (worst case: turns + grading reserve)`,
  ]
  if (forecast.measured) {
    lines.push(
      `Measured turns: ${usd(forecast.measured.turns)} (each request is still reserved at its full worst case when it is sent; held per request at the largest of that model's own measured usage x ${MEASURED_MARGIN}, never above ${config.maxOutputTokens} output tokens, one attempt per turn: a retry is paid from free budget or not sent; with ${MEASURE_REQUESTS} measured requests per model the p95 is the largest)`,
      `Measured grading reserve: ${usd(forecast.measured.grading)} (${measuredGraderMicro(ctx) === null ? `${config.graderModel} was not measured: one worst-case grader call per turn, for a reply up to the measured bound` : `one grader call per turn at the measured grader call x ${MEASURED_MARGIN}, never above its worst case`}; a grader retry is paid from free budget or not sent)`,
      `Measured total: ${usd(forecast.measured.total)} (measured: turns + grading reserve, what the sweep sets aside; a request may still be billed up to its worst case, and the cap on what is spent holds either way)`,
      `In-flight margin: ${usd(forecast.measured.margin)} (kept beside each case's hold, as the ledger requires before it holds one, what the requests in flight already reserved above their plan counted towards it: ${ctx.options.concurrency} request(s) in flight x the largest gap between a request's full reservation and its measured plan)`,
    )
    const unmeasured = ctx.options.sweepModels.filter(
      (model) => measuredBounds(ctx.measurement!, model) === null,
    )
    if (unmeasured.length > 0) {
      lines.push(
        `Not measured, held at the full worst case (estimated input, ${config.maxOutputTokens} output tokens): ${unmeasured.join(', ')}`,
      )
    }
  }
  return lines
}

/**
 * What the smoke run before the sweep is forecast to spend, in micro-dollars, and the line that
 * says how: one grader call per set and case, counted at `SMOKE_CASES` cases however many the
 * cases found give an oracle, at the measured grader call x the margin, or while the grader is
 * not measured at the largest worst case of a planned smoke call.
 */
async function smokeForecast(ctx: RunContext): Promise<{ micro: number; line: string }> {
  const plan = await planSmoke({ ...ctx, out: () => undefined })
  if (plan.tasks.length === 0) {
    return {
      micro: 0,
      line: `Smoke grading: ${usd(0)} (no case has an oracle reply that passes its own checks: smoke would send nothing)`,
    }
  }
  const measured = measuredGraderMicro(ctx)
  const perCall =
    measured ??
    Math.max(
      ...plan.tasks.map(({ request }) =>
        worstCaseMicroUsd(
          requirePrices(ctx.config, [request.model])[request.model]!,
          request.estimatedInputTokens,
          request.maxOutputTokens,
        ),
      ),
    )
  const calls = SMOKE_SETS.length * SMOKE_CASES
  const basis =
    measured === null
      ? 'the largest worst case of a planned smoke grader call, the grader not being measured'
      : `the measured grader call x ${MEASURED_MARGIN}`
  return {
    micro: calls * perCall,
    line: `Smoke grading: ${microUsd(calls * perCall)} (${calls} grader call(s) x ${microUsd(perCall)}: ${basis}; counted at ${SMOKE_CASES} case(s) whether or not that many have an oracle reply)`,
  }
}

/**
 * The sweep forecast as `measure` prints it: the figures a dry sweep of the same shape gives, and
 * a verdict that also counts the smoke run, which is paid from the same cap before the sweep.
 */
async function sweepFitLines(ctx: RunContext, view: LedgerView): Promise<string[]> {
  const { options, cases } = ctx
  const planned = options.casesPlanned ?? cases.length
  const smoke = await smokeForecast(ctx)
  const forecast = sweepForecast(
    ctx,
    await planSweep(ctx),
    view,
    planned / cases.length,
    smoke.micro,
  )
  const scaled =
    planned === cases.length
      ? ''
      : `; scaled from the ${cases.length} case(s) found to ${planned} planned`
  return [
    `Sweep forecast for ${planned} case(s) x ${options.sweepModels.length} model(s) x ${options.repeats} repeat(s) (what a dry sweep prints${scaled}):`,
    `  Sweep turns: ${usd(forecast.worstTurns)} (worst case: every request and retry charged its full reservation)`,
    ...forecastLines(ctx, forecast, view).map((line) => `  ${line}`),
    `  ${smoke.line}`,
    forecast.measured === undefined
      ? 'Sweep fit: not measured yet, so there is no verdict: the worst case total above is not what a sweep is refused on.'
      : `Sweep fit: measured total ${usd(forecast.measured.total)} + ${usd(forecast.measured.margin)} in-flight margin + ${microUsd(smoke.micro)} smoke grading + ${usd(view.spentUsd)} spent + ${usd(view.heldUsd)} held against the cap of ${usd(view.capUsd)}: ${forecast.fits ? FITS_VERDICT : 'does NOT fit'}`,
  ]
}

function graderRequest(ctx: RunContext, evalCase: EvalCase, response: ModelResponse): ModelRequest {
  const { graderModel, graderMaxOutputTokens, graderEffort } = ctx.config
  return buildGraderRequest(
    evalCase,
    response,
    ctx.rubric,
    graderModel,
    graderMaxOutputTokens,
    graderEffort,
  )
}

/** Decimals of a rate, a mean and a difference in the summary. */
const SUMMARY_DECIMALS = 2

/** One arm of the grade summary: the asked model's checked turns, scores, refusals and turn spend. */
interface ArmSummary {
  readonly model: string
  readonly pass: PassCount
  readonly scores: readonly number[]
  readonly refusals: number
  /** Every ledger entry of the arm's turns, dropped and incomplete cases included: real money. */
  readonly totalCostMicro: number
  /** The arm's whole cases, the ones its checks and verdict count. */
  readonly completeCases: number
  /** The ledger entries of the arm's turns in those cases. */
  readonly completeCostMicro: number
}

/** The cost of a whole case of this arm, which a verdict compares; `n/a` with no whole case. */
function perCaseCost(arm: ArmSummary): string {
  return arm.completeCases === 0 ? 'n/a' : microUsd(arm.completeCostMicro / arm.completeCases)
}

/** `0.80 [0.49, 0.94]`, or with `sign` `-0.10 [-0.44, +0.26]`; `n/a` for no interval. */
function intervalText(interval: Interval | null, sign: boolean): string {
  if (interval === null) return 'n/a'
  const text = (value: number): string => {
    // Rounded first: a value that rounds to zero prints as +0.00, never -0.00.
    const rounded = Number(value.toFixed(SUMMARY_DECIMALS))
    return `${sign && rounded >= 0 ? '+' : ''}${rounded.toFixed(SUMMARY_DECIMALS)}`
  }
  return `${text(interval.estimate)} [${text(interval.low)}, ${text(interval.high)}]`
}

function verdictText(result: Verdict, candidate: ArmSummary, baseline: ArmSummary): string {
  if (result === 'worse') return `worse; ${baseline.model} stays.`
  if (result === 'not-enough-data') return 'not enough data for a verdict.'
  const name = result === 'better' ? 'better' : 'within noise'
  return `${name}; cost and refusals decide (cost per complete case ${perCaseCost(candidate)} vs ${perCaseCost(baseline)}, refusals ${candidate.refusals} vs ${baseline.refusals}).`
}

/**
 * Per arm, the pass rate (Wilson) and the mean judge score (normal) with their
 * 95% intervals; then each candidate in `baselines` against its baseline,
 * candidate minus baseline (Newcombe, Welch), with the verdict of the decision
 * rule. A grade another model served is counted apart and scored nowhere.
 */
function armSummaryLines(
  ctx: RunContext,
  checkLines: readonly CheckLine[],
  entries: readonly LedgerEntry[],
): string[] {
  const { options, config } = ctx
  const armOf = new Map(checkLines.map((line) => [line.key, line.turnModel]))
  // The last answer per turn: a failed call is followed by the one that answered.
  const answered = new Map<string, GradeLine>()
  for (const line of readJsonl(path.join(options.resultsDir, GRADES_FILE), gradeLineSchema)) {
    if (line.status !== 'failed' && armOf.has(line.key)) answered.set(line.key, line)
  }
  let graderMismatch = 0
  let staleGrader = 0
  const scores = new Map<string, number[]>()
  for (const line of answered.values()) {
    // Made by a grader the config no longer names: kept, counted apart, never graded again.
    if (line.graderModel !== undefined && line.graderModel !== config.graderModel) {
      staleGrader += 1
      continue
    }
    if (
      line.graderServedModel !== undefined &&
      (line.graderModel === undefined ||
        !servedModelMatches(line.graderModel, line.graderServedModel))
    ) {
      graderMismatch += 1
      continue
    }
    if (line.grade === undefined) continue
    const rubric = Object.values(line.grade)
    const arm = armOf.get(line.key)!
    const score = rubric.reduce((sum, value) => sum + value, 0) / rubric.length
    scores.set(arm, [...(scores.get(arm) ?? []), score])
  }
  const arms = new Map(
    options.sweepModels.map((model): [string, ArmSummary] => {
      const turns = checkLines.filter((line) => line.turnModel === model)
      const turnKeys = new Set(turns.map((line) => line.key))
      const armEntries = entries.filter((entry) => entry.label.startsWith(`turn:${model}:`))
      return [
        model,
        {
          model,
          pass: { passed: turns.filter((line) => line.pass).length, total: turns.length },
          scores: scores.get(model) ?? [],
          refusals: turns.filter((line) => line.outcome === 'refused').length,
          totalCostMicro: armEntries.reduce((sum, entry) => sum + entry.costMicroUsd, 0),
          completeCases: new Set(turns.map((line) => line.caseId)).size,
          completeCostMicro: armEntries
            .filter((entry) => turnKeys.has(entry.label))
            .reduce((sum, entry) => sum + entry.costMicroUsd, 0),
        },
      ]
    }),
  )
  const lines = [...arms.values()].map(
    (arm) =>
      `Arm ${arm.model}: pass ${intervalText(wilsonInterval(arm.pass), false)} (${arm.pass.passed} of ${arm.pass.total} turns), judge score ${intervalText(meanInterval(arm.scores), false)} (${arm.scores.length} grade(s)), refusals ${arm.refusals}, cost ${microUsd(arm.totalCostMicro)} spent in total, ${perCaseCost(arm)} per complete case.`,
  )
  for (const [candidateModel, baselineModel] of Object.entries(config.baselines)) {
    const candidate = arms.get(candidateModel)
    const baseline = arms.get(baselineModel)
    if (candidate === undefined || baseline === undefined) continue
    const pass = newcombeDifference(candidate.pass, baseline.pass)
    const score = welchDifference(candidate.scores, baseline.scores)
    lines.push(
      `${candidateModel} vs ${baselineModel}: pass ${intervalText(pass, true)}, score ${intervalText(score, true)} -> ${verdictText(verdict(pass, score), candidate, baseline)}`,
    )
  }
  lines.push(`Grader model mismatch, not counted: ${graderMismatch}.`)
  lines.push(`Stale grader, not counted: ${staleGrader}.`)
  return lines
}

async function planGrade(ctx: RunContext): Promise<ModePlan> {
  const { options, config, cases } = ctx
  // The last answered line per key wins: a failed turn may have been retried. Only the
  // `--models` arms are checked and graded.
  const turns = new Map<string, TurnLine>()
  // Every model that answered a case, graded now or not: a case's reserve is given back only
  // by a grade that covered all of them.
  const answeredBy = new Map<string, Set<string>>()
  for (const turn of readJsonl(path.join(options.resultsDir, TURNS_FILE), turnLineSchema)) {
    if (turn.finishReason === undefined) continue
    if (!answeredBy.has(turn.caseId)) answeredBy.set(turn.caseId, new Set())
    answeredBy.get(turn.caseId)!.add(turn.model)
    if (options.sweepModels.includes(turn.model)) turns.set(turn.key, turn)
  }
  if (turns.size === 0) {
    throw new Error(`no recorded turn in ${options.resultsDir}; run sweep first`)
  }
  const graded = new Set(
    readJsonl(path.join(options.resultsDir, GRADES_FILE), gradeLineSchema)
      .filter((grade) => grade.status !== 'failed')
      .map((grade) => grade.key),
  )
  const checkLines: CheckLine[] = []
  const tasks: EvalTask[] = []
  const ungraded: TurnOutcome[] = []
  /** Per arm (the model asked), the turns another model served: never checked or graded. */
  const mismatched = new Map<string, number>()
  let passed = 0
  // A case counts only whole: one a stopped sweep left incomplete is not checked or graded.
  const incomplete = new Set(
    caseProgress(ctx)
      .filter(({ pending }) => pending.length > 0)
      .map(({ evalCase }) => evalCase.id),
  )
  const dropped = [...turns.values()].filter((turn) => incomplete.has(turn.caseId))
  const graderPrice = requirePrices(config, [config.graderModel])[config.graderModel]!
  // A grader request the ledger already holds for a turn has used that turn's share of the hold.
  const ledgerEntries = readLedger(ledgerOptionsFor(options, config, [config.graderModel])).entries
  const paid = new Set(ledgerEntries.map((entry) => entry.label))
  /** Per whole case, the turns the grader owes an answer for. */
  const gradable = new Map<string, string[]>()
  for (const turn of turns.values()) {
    if (!mismatched.has(turn.model)) mismatched.set(turn.model, 0)
    if (incomplete.has(turn.caseId)) continue
    // Every whole case is listed, so one whose turns all came from another model frees its reserve.
    if (!gradable.has(turn.caseId)) gradable.set(turn.caseId, [])
    // A turn another model served is not the asked model's reply: no check, no grade.
    const served = { finishReason: turn.finishReason!, servedModel: turn.servedModel }
    if (responseOutcome(turn.model, served) === 'model-mismatch') {
      mismatched.set(turn.model, mismatched.get(turn.model)! + 1)
      continue
    }
    const evalCase = cases.find((candidate) => candidate.id === turn.caseId)
    if (evalCase === undefined) {
      throw new Error(
        `turn ${turn.key} names case ${turn.caseId}, which is not in ${options.casesDir}`,
      )
    }
    const response: ModelResponse = {
      text: turn.text ?? '',
      toolCalls: turn.toolCalls ?? [],
      finishReason: turn.finishReason!,
      rawFinishReason: turn.rawFinishReason,
      usage: undefined,
    }
    const result = await runDeterministicChecks(evalCase, response)
    if (result.pass) passed += 1
    const meta = { turnModel: turn.model, caseId: turn.caseId, repeat: turn.repeat }
    checkLines.push(checkLine(turn, evalCase, result))
    // A refusal has no reply to grade and a truncated turn only part of one:
    // each stays the outcome it is and is never graded as a normal reply.
    if (result.outcome !== 'answered') {
      ungraded.push(result.outcome)
      continue
    }
    gradable.get(turn.caseId)!.push(turn.key)
    // An already graded turn is not paid for twice.
    if (!graded.has(turn.key)) {
      const request = graderRequest(ctx, evalCase, response)
      const key = `grade:${turn.key}`
      const share = Math.min(
        worstCaseMicroUsd(graderPrice, request.estimatedInputTokens, request.maxOutputTokens),
        gradingHoldMicro(ctx, evalCase, replyBound(ctx, turn.model)),
      )
      // The task carries the turn's model for the record only: the grader never sees it.
      tasks.push({
        key,
        meta,
        request,
        // The first attempt is paid from the one attempt the sweep held back for this
        // turn; what that does not cover, every retry, and a turn whose share an earlier
        // run used up, need free budget, or the call is not sent.
        ...(paid.has(key)
          ? {}
          : {
              draw: {
                kind: 'grading' as const,
                label: turn.caseId,
                plannedMicroUsd: share,
                firstAttemptOnly: true,
              },
            }),
      })
    }
  }
  ctx.out(
    `Dropped: ${new Set(dropped.map((turn) => turn.caseId)).size} incomplete case(s) (not every model and repeat recorded), ${dropped.length} turn(s) left out of the checks and the grading. Re-run sweep with the same --models and --repeats to complete them.`,
  )
  ctx.out(
    `Deterministic checks: ${passed} of ${checkLines.length} turns pass (${options.confirmSpend ? CHECKS_FILE : `dry run: ${CHECKS_FILE} not written`})`,
  )
  for (const line of checkSummaryLines(checkLines)) ctx.out(line)
  ctx.out(`Not sent to the grader: ${outcomeCounts(ungraded, ['truncated', 'refused'])}.`)
  ctx.out(
    `Model mismatch, not checked or graded: ${[...mismatched].map(([arm, count]) => `${arm} ${count}`).join(', ')}.`,
  )
  // A spending run prints the summary once, after its grades are in.
  if (!options.confirmSpend) {
    for (const line of armSummaryLines(ctx, checkLines, ledgerEntries)) ctx.out(line)
  }

  const counts = { graded: 0, unparseable: 0, failed: 0 }
  return {
    tasks,
    models: [config.graderModel],
    concurrency: options.concurrency,
    // Deterministic, so the whole file is rewritten on every spending grade run.
    prepare: () =>
      writeFileSync(
        path.join(options.resultsDir, CHECKS_FILE),
        `${checkLines.map((line) => JSON.stringify(line)).join('\n')}\n`,
      ),
    onRecord: (record) => {
      const outcome = record.response ? parseGrade(record.response) : { status: 'failed' as const }
      counts[outcome.status] += 1
      if (outcome.status !== 'failed') graded.add(record.key.slice('grade:'.length))
      ctx.append(GRADES_FILE, {
        ...recordLine(record, {
          graderModel: record.model,
          graderServedModel: record.response?.servedModel,
          ...stopReasonOf(record),
          ...outcome,
        }),
        key: record.key.slice('grade:'.length),
        model: undefined,
      })
    },
    report: async (_records, ledger) => {
      // A case with nothing left to grade needs no reserve: what it did not use is free again.
      for (const [caseId, keys] of gradable) {
        const coveredAll = [...answeredBy.get(caseId)!].every((m) =>
          options.sweepModels.includes(m),
        )
        if (!ledger.blocked && coveredAll && keys.every((key) => graded.has(key))) {
          ledger.releaseHold('grading', caseId)
        }
      }
      return [
        `Rubric grades: ${counts.graded} graded, ${counts.unparseable} unparseable, ${counts.failed} failed`,
        ...armSummaryLines(ctx, checkLines, ledger.entries),
        `Grading reserve still held: ${usd(ledger.heldUsd)} (for turns not graded yet).`,
      ]
    },
  }
}

const SMOKE_SETS = ['oracle', 'null'] as const
type SmokeSet = (typeof SMOKE_SETS)[number]

function idList(cases: readonly EvalCase[]): string {
  return cases.length === 0 ? 'none' : cases.map((evalCase) => evalCase.id).join(', ')
}

/**
 * The smoke run: the picked cases' oracle replies and the null reply, through
 * the same checks and the same grader call as a sweep's turns, paid from the
 * same ledger. No model turn is sent, and nothing is resumed: a re-run sends
 * every call again and is judged on its own calls only.
 */
async function planSmoke(ctx: RunContext): Promise<ModePlan> {
  const { config, cases } = ctx
  const oracles = new Map<string, ModelResponse>()
  const failsOwnChecks = new Set<string>()
  for (const evalCase of cases) {
    const reply = oracleReply(evalCase)
    if (reply === null) continue
    if ((await runDeterministicChecks(evalCase, reply)).pass) oracles.set(evalCase.id, reply)
    else failsOwnChecks.add(evalCase.id)
  }
  const { picked, skipped } = pickSmokeCases(cases, (c) => oracles.has(c.id), SMOKE_CASES)
  const tasks: EvalTask[] = []
  const passed: Record<SmokeSet, number> = { oracle: 0, null: 0 }
  /** Per task key, whether its reply passed the deterministic checks. */
  const checked = new Map<string, boolean>()
  for (const set of SMOKE_SETS) {
    for (const evalCase of picked) {
      const reply = set === 'oracle' ? oracles.get(evalCase.id)! : NULL_REPLY
      const { pass } = await runDeterministicChecks(evalCase, reply)
      if (pass) passed[set] += 1
      const key = `smoke:${set}:${evalCase.id}`
      checked.set(key, pass)
      // No draw: paid from free budget, reserved at its full worst case like every request.
      tasks.push({
        key,
        meta: { set, caseId: evalCase.id },
        request: graderRequest(ctx, evalCase, reply),
      })
    }
  }
  ctx.out(`Smoke cases: ${picked.length} picked of ${SMOKE_CASES} wanted: ${idList(picked)}`)
  if (picked.length < SMOKE_CASES) {
    ctx.out(
      `Fewer than ${SMOKE_CASES} cases have an oracle reply that passes its own checks: the smoke runs on ${picked.length}.`,
    )
  }
  ctx.out(`Skipped, no oracle reply: ${idList(skipped.filter((c) => !failsOwnChecks.has(c.id)))}`)
  ctx.out(
    `Skipped, oracle reply fails its own checks: ${idList(skipped.filter((c) => failsOwnChecks.has(c.id)))}`,
  )
  ctx.out(
    `Deterministic checks (no model): oracle ${passed.oracle} of ${picked.length} pass, null ${passed.null} of ${picked.length} pass`,
  )
  ctx.out('A re-run sends every smoke grader call again: there is no resume.')

  let stop = false
  return {
    tasks,
    // The sweep models too: the gate on the sweep's fit prices them.
    models: [config.graderModel, ...ctx.options.sweepModels],
    concurrency: ctx.options.concurrency,
    prepare: () => undefined,
    onRecord: (record) => {
      const outcome = record.response ? parseGrade(record.response) : { status: 'failed' as const }
      ctx.append(
        SMOKE_FILE,
        recordLine(record, {
          pass: checked.get(record.key),
          graderModel: record.model,
          graderServedModel: record.response?.servedModel,
          ...stopReasonOf(record),
          ...outcome,
        }),
      )
    },
    report: async (records) => {
      const lines: string[] = []
      const result = (set: SmokeSet): SmokeSetResult => {
        // Only this run's calls: an earlier run's lines in smoke.jsonl are never counted.
        const scores = records.flatMap(({ response, model, meta }) => {
          if (meta.set !== set || response === undefined) return []
          // A grade another model served is not this grader's: the reply counts as ungraded.
          if (
            response.servedModel !== undefined &&
            !servedModelMatches(model, response.servedModel)
          ) {
            return []
          }
          const outcome = parseGrade(response)
          if (outcome.status !== 'graded') return []
          const rubric = Object.values(rubricScoresSchema.parse(outcome.grade))
          return [rubric.reduce((sum, value) => sum + value, 0) / rubric.length]
        })
        const pass = { passed: passed[set], total: picked.length }
        lines.push(
          `Smoke ${set}: pass ${intervalText(wilsonInterval(pass), false)} (${pass.passed} of ${pass.total} replies), judge score ${intervalText(meanInterval(scores), false)} (${scores.length} grade(s))`,
        )
        return { pass, scores }
      }
      const failures = smokeFailures(result('oracle'), result('null'))
      stop = failures.length > 0
      lines.push(`Smoke verdict: ${stop ? `STOP: ${failures.join('; ')}` : 'PASS'}`)
      return lines
    },
    exitCode: () => (stop ? EXIT_SMOKE_STOP : EXIT_OK),
  }
}

const PLANNERS: Readonly<Record<Mode, (ctx: RunContext) => Promise<ModePlan>>> = {
  measure: planMeasure,
  smoke: planSmoke,
  sweep: planSweep,
  grade: planGrade,
}

/** `redact` replaces the key, once `setSecret` has named it, in anything printed or written. */
async function run(
  deps: CliDeps,
  redact: (text: string) => string,
  setSecret: (key: string) => void,
): Promise<number> {
  const out = (line: string): void => deps.out(redact(line))
  const config = deps.config ?? EVAL_CONFIG
  if (deps.argv[0] === PROBE_MODE) {
    if (deps.argv.length !== 1) throw new Error('probe takes no flag and no other argument')
    // No key is read and none is set as the secret: the probe sends its own fixed credential.
    return runProbe({
      env: deps.env,
      out,
      createClient: deps.createClient,
      model: config.measureModel,
    })
  }
  if (deps.argv[0] === KEY_CHECK_MODE) {
    // The key is read to be searched for, never sent: no client is built and no file is written.
    return runKeyCheck({ env: deps.env, out, args: deps.argv.slice(1) })
  }
  const options = parseOptions(deps, config)
  if (options === null) {
    out(USAGE)
    return EXIT_OK
  }
  const cases = loadCases(options.casesDir)
  const ctx: RunContext = {
    options,
    config,
    cases,
    rubric: readFileSync(path.join(deps.evalDir, 'rubric.md'), 'utf8'),
    ...measurementContext(readMeasurement(options)),
    out,
    append: (file, value) => {
      const target = path.join(options.resultsDir, file)
      // A line cut short by a crash must not swallow the record written after it.
      const cut = existsSync(target) && !readFileSync(target, 'utf8').endsWith('\n')
      appendFileSync(target, `${cut ? '\n' : ''}${redact(JSON.stringify(value))}\n`)
    },
  }

  out(`Mode: ${options.mode}`)
  out(`Cases: ${cases.length} from ${options.casesDir}`)
  // What a dry run prints. A spending run plans again once it holds the lock.
  const preview = await PLANNERS[options.mode](ctx)
  const attempts = 1 + config.maxRetries
  out(
    `Planned requests: ${preview.tasks.length} (at most ${preview.tasks.length * attempts} with retries)`,
  )

  // Only here: a ledger read while planning never raises (under the lock it is already raised).
  const ledgerOptions = {
    ...ledgerOptionsFor(options, config, preview.models),
    raiseCap: options.raiseCap,
  }
  // Read-only: a dry run takes no lock and leaves the ledger file as it found it.
  const view = readLedger(ledgerOptions)
  // A blocked directory spends nothing, so its plan is refused, dry or not.
  if (view.blocked) {
    throw new Error(
      blockedMessage(view.blocked, view.entries, options.resultsDir, ledgerOptions.filePath),
    )
  }
  if (view.raisedFromUsd !== undefined && !options.confirmSpend) {
    out(`Would raise the cap: ${usd(view.raisedFromUsd)} → ${usd(view.capUsd)} (not written)`)
  }
  const worstCase = preview.tasks.reduce(
    (sum, { request }) =>
      sum +
      attempts *
        view.worstCaseUsd(request.model, request.estimatedInputTokens, request.maxOutputTokens),
    0,
  )
  out(`Cap: ${usd(view.capUsd)} (${usd(view.spentUsd)} spent so far in ${options.resultsDir})`)
  out(`Worst case: ${usd(worstCase)} (every request and retry charged its full reservation)`)
  let total = worstCase
  let forecast: SweepForecast | undefined
  let smokeMicro = 0
  if (options.mode === 'sweep') {
    forecast = sweepForecast(ctx, preview, view, 1)
    total = forecast.worstTotal
    for (const line of forecastLines(ctx, forecast, view)) out(line)
  }
  if (options.mode === 'smoke') {
    // The smoke runs before the sweep under the same cap: it is gated on the fit of the sweep
    // that follows it, the forecast smoke grading counted, as `measure` reports it. Nothing is
    // printed of it here; with no measurement there is no verdict, as for a sweep.
    smokeMicro = (await smokeForecast(ctx)).micro
    const planned = options.casesPlanned ?? cases.length
    forecast = sweepForecast(ctx, await planSweep(ctx), view, planned / cases.length, smokeMicro)
  }
  // A confirmed measure prints the forecast once, after it has measured: a preview here would be a
  // second verdict, from the measurement before this one.
  if (options.mode === 'measure' && !options.confirmSpend) {
    for (const line of await sweepFitLines(ctx, view)) out(line)
  }
  // Said, never refused: the cap is held request by request, by `reserve`. Written
  // like the ledger's own check, so anything but a proven fit is reported.
  if (!(view.spentUsd + view.heldUsd + total <= view.capUsd)) {
    out(
      `Worst case exceeds the cap (${usd(total)} worst case + ${usd(view.spentUsd)} spent is above ${usd(view.capUsd)}): the run stops at the cap, possibly before every request is sent. Each request is reserved in full before it is sent, so the cap holds; a re-run resumes what was left.`,
    )
  }
  const paying = options.mode === 'smoke' || options.mode === 'sweep'
  // `grade` sends only grader requests, so it answers to the same probe record, for the grader alone.
  const gated = paying || options.mode === 'grade'
  // Checked before any forecast verdict is drawn from the measurement: one taken on another
  // request shape sizes and verifies nothing for this one.
  if (paying && ctx.rawMeasurement !== null) {
    const recorded = ctx.rawMeasurement.requestFingerprint
    if (recorded === undefined) {
      out(
        'Warning: the measurement records no request fingerprint (written before they were recorded), so it cannot be checked against the request that would be sent; run measure again to record one.',
      )
    } else if (recorded !== (await requestPrefixFingerprint())) {
      out(
        'Refused: the measurement was taken on another request shape (the system prompt or the tools differ from the ones that would be sent now): nothing is sent. Run measure again.',
      )
      return EXIT_SMOKE_STOP
    }
  }
  // The one plan that is refused: the forecast for the shape asked for does not
  // fit, and which cases to leave out is not the harness's call.
  if (forecast?.measured && !forecast.fits) {
    out(
      `Measured forecast exceeds the cap (measured total ${usd(forecast.measured.total)} + ${usd(forecast.measured.margin)} in-flight margin${options.mode === 'smoke' ? ` + ${microUsd(smokeMicro)} smoke grading` : ''} + ${usd(view.spentUsd)} spent + ${usd(view.heldUsd)} held is above ${usd(view.capUsd)}; worst case total ${usd(forecast.worstTotal)}): nothing is sent. Stop and report the forecasts above; the sweep does not trim cases on its own.`,
    )
    return EXIT_CAP_REACHED
  }
  const failedProbes = ctx.probeFailures
  if (gated && failedProbes.length > 0) {
    out(
      `Refused: the measurement names ${failedProbes.map(({ model, reason }) => `${model} (${reason})`).join(', ')} as failing the served-model check: nothing is sent. Stop and report; the owner decides. Run measure again once it is settled.`,
    )
    return EXIT_SMOKE_STOP
  }
  // Every model the run would pay for must have been verified by measure; checked before any key.
  const paidModels = paying
    ? [...new Set([...options.sweepModels, config.graderModel])]
    : options.mode === 'grade'
      ? [config.graderModel]
      : []
  const unverified = paidModels.filter((model) => !ctx.probeVerified.includes(model))
  if (unverified.length > 0) {
    const names = unverified.join(', ')
    if (options.confirmSpend) {
      out(
        `Refused: ${names} ${unverified.length === 1 ? 'has' : 'have'} not been verified by measure (no served-model check passed in the measurement): nothing is sent. Run measure first, on these models.`,
      )
      return EXIT_SMOKE_STOP
    }
    out(`Would refuse: ${names} not verified by measure; run measure first before --confirm-spend.`)
  }
  if (!options.confirmSpend) {
    out(
      'Dry run: nothing was sent and nothing was written. Add --confirm-spend to send these requests.',
    )
    return EXIT_OK
  }

  if (deps.env[BASE_URL_ENV]) {
    throw new Error(
      `${BASE_URL_ENV} is set: the provider client would send the key and every request to that host. Unset it to spend.`,
    )
  }
  // The only read of a key: no other variable is looked at, so one set for other tooling is never spent on.
  const apiKey = deps.env[API_KEY_ENV]?.trim()
  if (!apiKey) {
    throw new Error(
      `${API_KEY_ENV} is not set or is blank: a --confirm-spend run reads its key from that variable only.`,
    )
  }
  setSecret(apiKey)
  mkdirSync(options.resultsDir, { recursive: true })
  // Takes the directory's lock, then reads the ledger again under it.
  const ledger = openLedger({
    ...ledgerOptions,
    lockOwner: { pid: deps.proc.pid, startedAt: new Date().toISOString() },
  })
  if (ledger.raisedFromUsd !== undefined) {
    out(`Cap raised: ${usd(ledger.raisedFromUsd)} → ${usd(ledger.capUsd)}`)
  }
  // A request in flight at a signal stays an open reservation: the next run charges it in full.
  const onSignal = (): void => {
    ledger.close()
    deps.proc.exit(EXIT_INTERRUPTED)
  }
  for (const signal of STOP_SIGNALS) deps.proc.once(signal, onSignal)
  try {
    // Planned again under the lock: another run may have recorded turns between
    // the plan above and the lock, and what is recorded is never sent twice.
    const plan = await PLANNERS[options.mode]({ ...ctx, out: () => undefined })
    if (plan.tasks.length !== preview.tasks.length) {
      out(
        `Planned again under the lock: ${plan.tasks.length} request(s) to send (the results directory changed after the plan above).`,
      )
    }
    plan.prepare()
    const outcome = await runTasks({
      tasks: plan.tasks,
      client: deps.createClient(apiKey),
      ledger,
      concurrency: plan.concurrency,
      maxRetries: config.maxRetries,
      onRecord: plan.onRecord,
      startBlock: (label) => {
        const block = plan.blocks!.get(label)!
        return ledger.holdBlock(label, block.turnsMicro, block.gradingMicro, block.marginMicro)
      },
    })
    for (const line of await plan.report(outcome.records, ledger)) out(line)
    out(`Sent ${outcome.sent} request(s); ${usd(ledger.spentUsd)} of ${usd(ledger.capUsd)} spent.`)
    const unsent = plan.tasks.length - outcome.records.length
    const kept = `Partial results are kept in ${options.resultsDir}.`
    if (outcome.aborted !== undefined) {
      const block = ledger.blocked
        ? ` This results directory is now blocked and every later run in it is refused: ${unblockHint(ledgerOptions.filePath, ledger.blocked.reason === REASON_WRITE_FAILED)}`
        : ''
      out(
        `Stopped: ${outcome.aborted}. ${outcome.sent} request(s) had been sent; none was started after the error, and every one in flight was awaited and settled before the lock was released.${block} ${kept}`,
      )
      return EXIT_REFUSED
    }
    if (outcome.overrun) {
      const { label, costMicroUsd, reservedMicroUsd } = outcome.overrun
      out(
        `Stopped: ${label} was billed ${microUsd(costMicroUsd)}, above its reservation of ${microUsd(reservedMicroUsd)}, so the input estimate is not an upper bound and the cap can no longer be guaranteed. ${unsent} request(s) not sent. This results directory is now blocked and every later run in it is refused: ${unblockHint(ledgerOptions.filePath, false)} ${kept}`,
      )
      return EXIT_CAP_REACHED
    }
    if (outcome.stoppedByFailures) {
      const last = outcome.records.filter((record) => record.error !== undefined).at(-1)
      out(
        `Stopped after ${outcome.failureLimit} consecutive failures (last: ${last?.error}): ${unsent} request(s) not sent. Each failure was charged its full reservation; fix the cause, then re-run to resume. ${kept}`,
      )
      return EXIT_REFUSED
    }
    if (outcome.stoppedByCap) {
      const retries =
        outcome.retriesNotSent === 0
          ? ''
          : ` (${outcome.retriesNotSent} of them a retry: a retry is paid from free budget only where one attempt was held, and one that does not fit is not sent)`
      out(`Spend cap reached: ${unsent} request(s) not sent${retries}. ${kept}`)
      return EXIT_CAP_REACHED
    }
    return plan.exitCode?.() ?? EXIT_OK
  } finally {
    for (const signal of STOP_SIGNALS) deps.proc.off(signal, onSignal)
    if (!ledger.close()) {
      out(
        `${ledgerOptions.filePath} could not be written at the end either, so its lock is left in place: the file is behind what was sent. Compare it with the usage the provider reports for the key before deleting the lock.`,
      )
    }
  }
}

/** Runs one CLI invocation and returns its exit code. Never throws for a refusal. */
export async function main(deps: CliDeps): Promise<number> {
  let secret: string | undefined
  // The key is never an output: anything that would print or record it gets a marker instead.
  const redact = (text: string): string => (secret === undefined ? text : redactKey(text, secret))
  try {
    return await run(deps, redact, (key) => {
      secret = key
    })
  } catch (error) {
    deps.out(redact(`Refused: ${error instanceof Error ? error.message : String(error)}`))
    return EXIT_REFUSED
  }
}
