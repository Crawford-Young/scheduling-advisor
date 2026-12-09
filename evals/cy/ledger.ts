import {
  closeSync,
  existsSync,
  fsyncSync,
  openSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import { z } from 'zod'
import type { ModelPrice } from './config'
import { acquireLock, type LockOwner } from './lock'

/**
 * The spend ledger of ONE results directory: it prices every response from
 * its reported usage and holds the hard cap. What it enforces, exactly:
 *
 * - A request may only be sent after `reserve` returns a reservation for its
 *   worst-case cost, and `reserve` returns none unless spent + reserved + that
 *   worst case is at or under the cap. The check is written so that a value
 *   that is not a number refuses. `reserve` is synchronous, so two requests in
 *   one process never both pass on the same remaining budget.
 * - Money is held in whole micro-dollars (integers), so no sum can drift past
 *   the cap by rounding. Prices and costs round UP; the cap rounds DOWN.
 * - `openLedger` holds an exclusive lock file for as long as the ledger is
 *   open, so two processes never spend from one directory at once.
 * - A reservation is settled once: a second `settle` for the same id returns
 *   the entry already made and adds nothing.
 * - `settle` replaces a reservation with the billed cost. Usage that is
 *   missing or not a count is charged the full reservation. A bill ABOVE its
 *   reservation is recorded as billed and ends the run: nothing is reserved
 *   after it. That is the one way spent can pass the cap, by at most what the
 *   requests in flight at that moment were billed over their reservations.
 * - That stop outlives the run: the settle writes a `blocked` marker into the
 *   file, and while the marker is there no ledger opened on the file reserves
 *   anything. Nothing in the code removes it; a person edits it out.
 * - The file is checked on open: spent must equal the sum of its entries, a
 *   reservation left open by a dead run is charged in full, a missing ledger
 *   beside earlier results is refused, and the lowest cap the directory has
 *   run under is kept. Only `raiseCap` lifts it, to the cap asked for and only
 *   above the stored one; the raise is recorded in `capRaises`, never as spend.
 *
 * The reservation is only as good as the input estimate handed to `reserve`
 * (see `estimateTokens` in `request.ts`), and the cap covers one results
 * directory: a second directory is a second budget.
 */

/** Micro-dollars per dollar; also tokens per million, so a per-MTok dollar price is micro-dollars per token. */
const MICRO_PER_USD = 1_000_000
/** Prices are held per token in thousandths of a micro-dollar, so sub-micro prices stay integers. */
const PRICE_UNITS_PER_MICRO = 1000
/** Decimals kept when a price is scaled, to drop binary float noise before rounding up. */
const PRICE_SCALE_DECIMALS = 6
const LEDGER_VERSION = 2
/** Decimals a dollar amount is printed with in a refusal. */
const USD_DECIMALS = 4
const TMP_SUFFIX = '.tmp'
const LOCK_SUFFIX = '.lock'
const REASON_NO_USAGE = 'no usage reported'
const REASON_LEFT_OPEN = 'left open by an earlier run'
const REASON_OVER_RESERVATION = 'billed above its reservation'
/** The block a failed ledger write leaves: what is on disk may be behind what was sent. */
export const REASON_WRITE_FAILED = 'the ledger could not be written'

/** Token counts as the provider reports them; input is net of cache reads and writes. */
export interface TokenUsage {
  readonly inputTokens: number | undefined
  readonly outputTokens: number | undefined
  readonly cacheReadTokens: number | undefined
  readonly cacheWriteTokens: number | undefined
}

const countSchema = z.number().int().nonnegative()
const microSchema = z.number().int().nonnegative()

const usageSchema = z.object({
  inputTokens: countSchema,
  outputTokens: countSchema,
  cacheReadTokens: countSchema.optional(),
  cacheWriteTokens: countSchema.optional(),
})

const entrySchema = z.object({
  id: z.string(),
  model: z.string(),
  label: z.string(),
  costMicroUsd: microSchema,
  /** `usage`: priced from reported tokens. `worst-case`: the reservation was charged. */
  basis: z.enum(['usage', 'worst-case']),
  /** Why the worst case was charged. */
  reason: z.string().optional(),
  /** Set when the bill was above the reservation; `reservedMicroUsd` is what had been reserved. */
  overReservation: z.literal(true).optional(),
  reservedMicroUsd: microSchema.optional(),
  usage: usageSchema.optional(),
})

const openSchema = z.object({
  id: z.string(),
  model: z.string(),
  label: z.string(),
  worstCaseMicroUsd: microSchema,
})

/**
 * Budget set aside for requests not yet sent. `turns`: the unsent requests of a
 * case a sweep has started (dropped when a run ends: nothing is in flight for
 * it). `grading`: what grading that case's turns can cost, kept until `grade`
 * has used or released it. `label` is the case id.
 */
const holdSchema = z.object({
  kind: z.enum(['turns', 'grading']),
  label: z.string(),
  microUsd: microSchema,
})

/** Why the directory reserves nothing, and the ledger entry that caused it. */
const blockSchema = z.object({ reason: z.string(), entryId: z.string() })

/** One raise of the stored cap by `raiseCap`, and when it was made. */
const capRaiseSchema = z.object({
  fromMicroUsd: microSchema,
  toMicroUsd: microSchema,
  at: z.string(),
})

const ledgerFileSchema = z.object({
  version: z.literal(LEDGER_VERSION),
  capMicroUsd: microSchema,
  spentMicroUsd: microSchema,
  open: z.array(openSchema),
  entries: z.array(entrySchema),
  /** Absent in a directory that may spend. A value that is not a marker fails the file. */
  blocked: blockSchema.optional(),
  /** Absent in a ledger written before holds existed: it loads as none. */
  holds: z.array(holdSchema).optional(),
  /** Absent until the cap is first raised: an older file loads with none. */
  capRaises: z.array(capRaiseSchema).optional(),
})

type LedgerFile = z.infer<typeof ledgerFileSchema>
export type LedgerEntry = z.infer<typeof entrySchema>
export type Reservation = z.infer<typeof openSchema>
export type LedgerBlock = z.infer<typeof blockSchema>
export type Hold = z.infer<typeof holdSchema>
export type HoldKind = Hold['kind']
type CapRaise = z.infer<typeof capRaiseSchema>

/** The hold a request is paid from: `plannedMicroUsd` is the share of it this request was planned at. */
export interface HoldDraw {
  readonly kind: HoldKind
  readonly label: string
  readonly plannedMicroUsd: number
}

/** What a dry run needs: the totals and the price of a request. Never writes. */
export interface LedgerView {
  /** The cap in force: the lowest of the asked cap and the one stored in the file. */
  readonly capUsd: number
  /** The stored cap `raiseCap` lifted, or would lift on a dry read; undefined when nothing was raised. */
  readonly raisedFromUsd: number | undefined
  readonly spentUsd: number
  readonly entries: readonly LedgerEntry[]
  /** Set while the directory reserves nothing: a bill came in above its reservation, in this run or an earlier one. */
  readonly blocked: LedgerBlock | undefined
  /** Worst-case cost of one request; throws for a model with no price, NaN for a size that is not a count. */
  worstCaseUsd(model: string, estimatedInputTokens: number, maxOutputTokens: number): number
  /** The same in whole micro-dollars. */
  worstCaseMicro(model: string, estimatedInputTokens: number, maxOutputTokens: number): number
  /** What is held under a kind and label, in micro-dollars; 0 when nothing is. */
  heldMicro(kind: HoldKind, label: string): number
  /** Everything held, in dollars: set aside, not spent. */
  readonly heldUsd: number
}

export interface SpendLedger extends LedgerView {
  readonly reservedUsd: number
  readonly remainingUsd: number
  /**
   * A reservation, or null unless the ledger is not blocked and spent +
   * reserved + held + this worst case is at or under the cap. With `draw`, the
   * planned share leaves that hold first, so a request is paid from the budget
   * set aside for it and from free budget only for what it lacks.
   */
  reserve(
    model: string,
    label: string,
    estimatedInputTokens: number,
    maxOutputTokens: number,
    draw?: HoldDraw,
  ): Reservation | null
  /**
   * Sets a case's budget aside before any of it is sent: `turnsMicro` for its
   * unsent requests, `gradingMicro` for grading its turns (an amount already
   * held for the case counts towards it), with `marginMicro` left free beside
   * them, less what the requests in flight have reserved above the share they
   * drew from a hold (that part is already reserved). False, and nothing held,
   * unless all of it fits under the cap. A hold never sends anything: `reserve`
   * alone admits a request, so no hold, granted or refused, lets one past the cap.
   */
  holdBlock(label: string, turnsMicro: number, gradingMicro: number, marginMicro: number): boolean
  /** Gives back all of a hold. */
  releaseHold(kind: HoldKind, label: string): void
  /** Replaces a reservation with the billed cost: priced usage, else the worst case. */
  settle(reservation: Reservation, usage: TokenUsage | undefined): LedgerEntry
  /**
   * Releases the directory lock; the ledger must not be used after it. When a
   * write had failed it is tried once more first, and if the state still
   * cannot reach the disk the lock is LEFT in place and this returns false: the
   * next run is refused until a person has looked.
   */
  close(): boolean
}

export interface LedgerOptions {
  /** The cap asked for; a lower one stored in the file wins. */
  readonly capUsd: number
  readonly prices: Readonly<Record<string, ModelPrice>>
  /** Where the ledger persists; an existing file's spend is carried forward. */
  readonly filePath: string
  /** Files beside the ledger that only a spending run writes: with one present, a missing ledger is refused. */
  readonly resultsFiles?: readonly string[]
  /** Written into the lock file; defaults to this process, now. */
  readonly lockOwner?: LockOwner
  /**
   * Raise the stored cap to `capUsd`, once: refused (throws) unless a ledger is stored and
   * `capUsd` is strictly above its cap. A blocked ledger is not raised. Spent and held stay.
   */
  readonly raiseCap?: boolean
}

/** Why a usage cannot be priced, or null when every count is a non-negative integer. */
export function usageProblem(usage: TokenUsage | undefined): string | null {
  if (usage === undefined) return REASON_NO_USAGE
  const parsed = usageSchema.safeParse(usage)
  if (parsed.success) return null
  return `usage not a token count: ${parsed.error.issues.map((issue) => issue.path.join('.')).join(', ')}`
}

function pricePerToken(perMTok: number): number {
  return Math.ceil(Number((perMTok * PRICE_UNITS_PER_MICRO).toFixed(PRICE_SCALE_DECIMALS)))
}

/** Cost in whole micro-dollars, rounded up; null when the usage is not a set of token counts. */
function priceUsageMicro(price: ModelPrice, usage: TokenUsage | undefined): number | null {
  const parsed = usageSchema.safeParse(usage)
  if (!parsed.success) return null
  const { inputTokens, outputTokens, cacheWriteTokens = 0, cacheReadTokens = 0 } = parsed.data
  return Math.ceil(
    (inputTokens * pricePerToken(price.inputPerMTok) +
      outputTokens * pricePerToken(price.outputPerMTok) +
      cacheWriteTokens * pricePerToken(price.cacheWritePerMTok) +
      cacheReadTokens * pricePerToken(price.cacheReadPerMTok)) /
      PRICE_UNITS_PER_MICRO,
  )
}

/** Cost in US dollars, or null when a count is missing, negative, fractional or not finite. */
export function priceUsage(price: ModelPrice, usage: TokenUsage): number | null {
  const micro = priceUsageMicro(price, usage)
  return micro === null ? null : micro / MICRO_PER_USD
}

function isCount(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0
}

function sum(values: readonly number[]): number {
  return values.reduce((total, value) => total + value, 0)
}

/** The stored state, or null when there is no file. Never falls back to zero spend for a bad file. */
function readLedgerFile(options: LedgerOptions): LedgerFile | null {
  const { filePath } = options
  if (!existsSync(filePath)) {
    const left = (options.resultsFiles ?? []).find((name) =>
      existsSync(path.join(path.dirname(filePath), name)),
    )
    if (left !== undefined) {
      throw new Error(
        `${filePath} is missing but ${left} exists beside it: an earlier run spent here and its ledger is gone. Refusing to start again from zero; restore the ledger or use a new results directory.`,
      )
    }
    return null
  }
  let stored: LedgerFile
  try {
    stored = ledgerFileSchema.parse(JSON.parse(readFileSync(filePath, 'utf8')))
  } catch {
    throw new Error(`Unreadable spend ledger ${filePath}; refusing to run`)
  }
  const total = sum(stored.entries.map((entry) => entry.costMicroUsd))
  if (total !== stored.spentMicroUsd) {
    throw new Error(
      `Spend ledger ${filePath} is inconsistent: spentMicroUsd ${stored.spentMicroUsd} but its entries add up to ${total}; refusing to run`,
    )
  }
  return stored
}

interface LedgerState {
  readonly capMicro: number
  /** The stored cap this open raises from, or undefined. */
  readonly raisedFromMicro: number | undefined
  readonly capRaises: readonly CapRaise[]
  readonly entries: LedgerEntry[]
  readonly blocked: LedgerBlock | undefined
  readonly holds: readonly Hold[]
  /** True when the state differs from the file and a spending run must write it. */
  readonly dirty: boolean
}

/** Micro-dollars as dollars, to the cent's hundredth, as the command line prints them. */
function dollars(micro: number): string {
  return `$${(micro / MICRO_PER_USD).toFixed(USD_DECIMALS)}`
}

function loadState(options: LedgerOptions): LedgerState {
  const { capUsd } = options
  if (!(Number.isFinite(capUsd) && capUsd > 0)) {
    throw new Error(`The spend cap must be a positive number of dollars, not ${capUsd}`)
  }
  // Rounded down: a cap that is not a whole number of micro-dollars is held below itself.
  const asked = Math.floor(capUsd * MICRO_PER_USD)
  const stored = readLedgerFile(options)
  if (stored === null) {
    if (options.raiseCap) {
      throw new Error(
        `There is no ledger at ${options.filePath}, so there is no stored cap: nothing to raise`,
      )
    }
    return {
      capMicro: asked,
      raisedFromMicro: undefined,
      capRaises: [],
      entries: [],
      blocked: undefined,
      holds: [],
      dirty: true,
    }
  }
  // A reservation still open on disk belongs to a run that died mid-request:
  // the provider may have billed it, so it is charged at its worst case.
  const entries = [
    ...stored.entries,
    ...stored.open.map((open): LedgerEntry => ({
      id: open.id,
      model: open.model,
      label: open.label,
      costMicroUsd: open.worstCaseMicroUsd,
      basis: 'worst-case',
      reason: REASON_LEFT_OPEN,
    })),
  ]
  // A block is never lifted by a raise: the blocked ledger keeps its cap and is refused as before.
  const raising = options.raiseCap === true && stored.blocked === undefined
  if (raising && !(asked > stored.capMicroUsd)) {
    throw new Error(
      `The cap to raise to, ${dollars(asked)}, is not above the cap of ${dollars(stored.capMicroUsd)} stored in ${options.filePath}: nothing to raise`,
    )
  }
  const capMicro = raising ? asked : Math.min(asked, stored.capMicroUsd)
  const raised: CapRaise[] = raising
    ? [{ fromMicroUsd: stored.capMicroUsd, toMicroUsd: asked, at: new Date().toISOString() }]
    : []
  const stale = stored.holds ?? []
  // A turns hold belongs to the run that made it; the grading reserve outlives it.
  const holds = stale.filter((hold) => hold.kind === 'grading')
  return {
    capMicro,
    raisedFromMicro: raising ? stored.capMicroUsd : undefined,
    capRaises: [...(stored.capRaises ?? []), ...raised],
    entries,
    blocked: stored.blocked,
    holds,
    dirty:
      stored.open.length > 0 || capMicro !== stored.capMicroUsd || holds.length !== stale.length,
  }
}

function holdKey(kind: HoldKind, label: string): string {
  return `${kind}:${label}`
}

function holdBook(initial: readonly Hold[]): {
  readonly map: Map<string, Hold>
  held(kind: HoldKind, label: string): number
  total(): number
  set(kind: HoldKind, label: string, microUsd: number): void
} {
  const map = new Map(initial.map((hold) => [holdKey(hold.kind, hold.label), hold]))
  const held = (kind: HoldKind, label: string): number =>
    map.get(holdKey(kind, label))?.microUsd ?? 0
  return {
    map,
    held,
    total: () => sum([...map.values()].map((hold) => hold.microUsd)),
    set(kind, label, microUsd) {
      if (microUsd > 0) map.set(holdKey(kind, label), { kind, label, microUsd })
      else map.delete(holdKey(kind, label))
    },
  }
}

/** Worst-case cost of one request in whole micro-dollars, rounded up; NaN for a size that is not a count. */
export function worstCaseMicroUsd(
  price: ModelPrice,
  estimatedInputTokens: number,
  maxOutputTokens: number,
): number {
  if (!isCount(estimatedInputTokens) || !isCount(maxOutputTokens)) return Number.NaN
  // Reserve input at the dearest class it can be billed in (normally a cache write).
  const inputPerToken = Math.max(
    pricePerToken(price.inputPerMTok),
    pricePerToken(price.cacheWritePerMTok),
    pricePerToken(price.cacheReadPerMTok),
  )
  return Math.ceil(
    (estimatedInputTokens * inputPerToken + maxOutputTokens * pricePerToken(price.outputPerMTok)) /
      PRICE_UNITS_PER_MICRO,
  )
}

function createPricer(prices: Readonly<Record<string, ModelPrice>>): {
  priceOf(model: string): ModelPrice
  worstCaseMicro(model: string, estimatedInputTokens: number, maxOutputTokens: number): number
} {
  function priceOf(model: string): ModelPrice {
    const price = prices[model]
    if (!price) throw new Error(`No price entry for model ${model}`)
    return price
  }
  return {
    priceOf,
    worstCaseMicro: (model, estimatedInputTokens, maxOutputTokens) =>
      worstCaseMicroUsd(priceOf(model), estimatedInputTokens, maxOutputTokens),
  }
}

function raisedFromUsd({ raisedFromMicro }: LedgerState): number | undefined {
  return raisedFromMicro === undefined ? undefined : raisedFromMicro / MICRO_PER_USD
}

/**
 * The ledger as a dry run sees it: totals and prices, with a reservation left
 * open on disk counted as spent. Takes no lock and writes nothing.
 */
export function readLedger(options: LedgerOptions): LedgerView {
  const state = loadState(options)
  const pricer = createPricer(options.prices)
  const holds = holdBook(state.holds)
  return {
    capUsd: state.capMicro / MICRO_PER_USD,
    raisedFromUsd: raisedFromUsd(state),
    spentUsd: sum(state.entries.map((entry) => entry.costMicroUsd)) / MICRO_PER_USD,
    entries: state.entries,
    blocked: state.blocked,
    worstCaseUsd: (model, estimatedInputTokens, maxOutputTokens) =>
      pricer.worstCaseMicro(model, estimatedInputTokens, maxOutputTokens) / MICRO_PER_USD,
    worstCaseMicro: pricer.worstCaseMicro,
    heldMicro: holds.held,
    heldUsd: holds.total() / MICRO_PER_USD,
  }
}

/** Writes `text`, if any, through an open file or directory, syncs it to the disk and closes it. */
function syncAndClose(handle: number, text?: string): void {
  try {
    if (text !== undefined) writeFileSync(handle, text)
    fsyncSync(handle)
  } finally {
    closeSync(handle)
  }
}

/**
 * Replaces `filePath` with `text` so that a crash or power loss leaves either
 * the old file or the new one, never a short one: the temp file is synced to
 * disk before the rename, and the directory after it so the rename itself is
 * on disk. A temp file that cannot be synced is not renamed.
 */
function writeDurably(filePath: string, text: string): void {
  const tmpPath = `${filePath}${TMP_SUFFIX}`
  syncAndClose(openSync(tmpPath, 'w'), text)
  renameSync(tmpPath, filePath)
  try {
    syncAndClose(openSync(path.dirname(filePath), 'r'))
  } catch {
    // Not every platform lets a directory be opened or synced (Windows
    // refuses): the rename has happened either way, so this is best effort.
  }
}

/**
 * The ledger of a spending run. Takes the directory's lock first and holds it
 * until `close`; throws if another run holds it or the file fails its checks.
 */
export function openLedger(options: LedgerOptions): SpendLedger {
  const { filePath } = options
  const release = acquireLock(
    `${filePath}${LOCK_SUFFIX}`,
    options.lockOwner ?? { pid: process.pid, startedAt: new Date().toISOString() },
  )
  let state: LedgerState
  try {
    state = loadState(options)
  } catch (error) {
    release()
    throw error
  }
  const { capMicro, entries, capRaises } = state
  const pricer = createPricer(options.prices)
  let spentMicro = sum(entries.map((entry) => entry.costMicroUsd))
  const open = new Map<string, Reservation>()
  const holds = holdBook(state.holds)
  let nextId = entries.length + 1
  /**
   * Set once a bill came in above its reservation, here or in an earlier run:
   * the estimate is not a bound, so nothing more is reserved. Written to the
   * file with every persist and never cleared by this code.
   */
  let blocked = state.blocked

  /** Per open reservation, what it reserved beyond the share it drew from a hold. */
  const excess = new Map<string, number>()

  const reservedMicro = (): number =>
    sum([...open.values()].map((reservation) => reservation.worstCaseMicroUsd))

  /** True while the file is behind the state in memory: the last write failed. */
  let unwritten = false

  function write(): void {
    const body: LedgerFile = {
      version: LEDGER_VERSION,
      capMicroUsd: capMicro,
      spentMicroUsd: spentMicro,
      open: [...open.values()],
      entries,
      ...(blocked ? { blocked } : {}),
      ...(holds.map.size > 0 ? { holds: [...holds.map.values()] } : {}),
      ...(capRaises.length > 0 ? { capRaises: [...capRaises] } : {}),
    }
    writeDurably(filePath, JSON.stringify(body, null, 2))
    unwritten = false
  }

  /**
   * Writes the state after a change to `id`. A failed write blocks the
   * directory, in memory at once and on disk with the next write that works:
   * the file may then be behind what was sent, so a person has to look.
   */
  function persist(id: string): void {
    try {
      write()
    } catch (error) {
      unwritten = true
      blocked ??= { reason: REASON_WRITE_FAILED, entryId: id }
      throw new Error(`${REASON_WRITE_FAILED} (${filePath}): ${String(error)}`)
    }
  }

  if (state.dirty) {
    try {
      persist('open')
    } catch (error) {
      // Nothing was reserved or sent under this lock, so it does not outlive the failure.
      release()
      throw error
    }
  }

  return {
    capUsd: capMicro / MICRO_PER_USD,
    raisedFromUsd: raisedFromUsd(state),
    get spentUsd() {
      return spentMicro / MICRO_PER_USD
    },
    get reservedUsd() {
      return reservedMicro() / MICRO_PER_USD
    },
    get remainingUsd() {
      return (capMicro - spentMicro - reservedMicro()) / MICRO_PER_USD
    },
    get entries() {
      return entries
    },
    get blocked() {
      return blocked
    },
    worstCaseUsd: (model, estimatedInputTokens, maxOutputTokens) =>
      pricer.worstCaseMicro(model, estimatedInputTokens, maxOutputTokens) / MICRO_PER_USD,
    worstCaseMicro: pricer.worstCaseMicro,
    heldMicro: holds.held,
    get heldUsd() {
      return holds.total() / MICRO_PER_USD
    },
    holdBlock(label, turnsMicro, gradingMicro, marginMicro) {
      const grading = Math.max(holds.held('grading', label), gradingMicro)
      const added = turnsMicro + grading - holds.held('grading', label)
      const committed = spentMicro + reservedMicro() + holds.total()
      // The margin is room for requests in flight above their planned share; what the
      // requests already in flight reserved above theirs is in `committed` and counts towards it.
      const margin = Math.max(0, marginMicro - sum([...excess.values()]))
      if (blocked || !(committed + added + margin <= capMicro)) return false
      holds.set('turns', label, turnsMicro)
      holds.set('grading', label, grading)
      persist(`hold:${label}`)
      return true
    },
    releaseHold(kind, label) {
      holds.set(kind, label, 0)
      persist(`hold:${label}`)
    },
    reserve(model, label, estimatedInputTokens, maxOutputTokens, draw) {
      const worst = pricer.worstCaseMicro(model, estimatedInputTokens, maxOutputTokens)
      const drawn = draw ? Math.min(holds.held(draw.kind, draw.label), draw.plannedMicroUsd) : 0
      // The hard stop, written so that anything but a proven fit refuses (a NaN compares false).
      if (blocked || !(spentMicro + reservedMicro() + holds.total() - drawn + worst <= capMicro)) {
        return null
      }
      if (draw) holds.set(draw.kind, draw.label, holds.held(draw.kind, draw.label) - drawn)
      const reservation: Reservation = { id: `r${nextId}`, model, label, worstCaseMicroUsd: worst }
      nextId += 1
      open.set(reservation.id, reservation)
      excess.set(reservation.id, worst - drawn)
      // Held before the write on purpose: if the write throws, the caller gets
      // no reservation to send with, and the amount stays reserved here and is
      // charged in full by the next run (over-counted, never under-counted).
      persist(reservation.id)
      return reservation
    },
    settle(reservation, usage) {
      if (!open.has(reservation.id)) {
        // Settled already (a caller that saw the write throw and tried again):
        // the entry stands as it was made, and nothing is charged twice.
        const settled = entries.find((entry) => entry.id === reservation.id)
        if (settled === undefined) {
          throw new Error(`Reservation ${reservation.id} is not open in this ledger`)
        }
        return settled
      }
      const reserved = reservation.worstCaseMicroUsd
      const problem = usageProblem(usage)
      const billed = priceUsageMicro(pricer.priceOf(reservation.model), usage)
      const base = { id: reservation.id, model: reservation.model, label: reservation.label }
      let entry: LedgerEntry
      if (billed === null) {
        entry = { ...base, costMicroUsd: reserved, basis: 'worst-case', reason: problem! }
      } else if (billed > reserved) {
        // The first such bill names the block; it is persisted with this settle.
        blocked ??= { reason: REASON_OVER_RESERVATION, entryId: reservation.id }
        entry = {
          ...base,
          costMicroUsd: billed,
          basis: 'usage',
          overReservation: true,
          reservedMicroUsd: reserved,
          usage: usageSchema.parse(usage),
        }
      } else {
        entry = { ...base, costMicroUsd: billed, basis: 'usage', usage: usageSchema.parse(usage) }
      }
      open.delete(reservation.id)
      excess.delete(reservation.id)
      spentMicro += entry.costMicroUsd
      entries.push(entry)
      persist(reservation.id)
      return entry
    },
    close() {
      if (unwritten) {
        try {
          write()
        } catch {
          return false
        }
      }
      release()
      return true
    },
  }
}
