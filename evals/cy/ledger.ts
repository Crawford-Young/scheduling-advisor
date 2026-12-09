import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { z } from 'zod'
import type { ModelPrice } from './config'

/**
 * The spend ledger: prices every response from its reported usage and holds
 * the hard cap. A request may only be sent after `reserve` returns a
 * reservation for its worst-case cost; `settle` then replaces the reservation
 * with what was actually billed. `reserve` is synchronous, so two requests can
 * never both pass the check on the same remaining budget: spent + reserved is
 * at or under the cap whenever a request is in flight.
 */

const TOKENS_PER_MTOK = 1_000_000
const LEDGER_VERSION = 1

/** Token counts as the provider reports them; input is net of cache reads and writes. */
export interface TokenUsage {
  readonly inputTokens: number | undefined
  readonly outputTokens: number | undefined
  readonly cacheReadTokens: number | undefined
  readonly cacheWriteTokens: number | undefined
}

const usageSchema = z.object({
  inputTokens: z.number().optional(),
  outputTokens: z.number().optional(),
  cacheReadTokens: z.number().optional(),
  cacheWriteTokens: z.number().optional(),
})

const entrySchema = z.object({
  id: z.string(),
  model: z.string(),
  label: z.string(),
  costUsd: z.number().nonnegative(),
  /** `usage`: priced from reported tokens. `worst-case`: the reservation was charged. */
  basis: z.enum(['usage', 'worst-case']),
  usage: usageSchema.optional(),
})

const openSchema = z.object({
  id: z.string(),
  model: z.string(),
  label: z.string(),
  worstCaseUsd: z.number().nonnegative(),
})

const ledgerFileSchema = z.object({
  version: z.literal(LEDGER_VERSION),
  spentUsd: z.number().nonnegative(),
  open: z.array(openSchema),
  entries: z.array(entrySchema),
})

export type LedgerEntry = z.infer<typeof entrySchema>
export type Reservation = z.infer<typeof openSchema>

export interface SpendLedger {
  readonly capUsd: number
  readonly spentUsd: number
  readonly reservedUsd: number
  readonly remainingUsd: number
  readonly entries: readonly LedgerEntry[]
  /** Worst-case cost of one request; throws for a model with no price. */
  worstCaseUsd(model: string, estimatedInputTokens: number, maxOutputTokens: number): number
  /** A reservation, or null when spent + reserved + this worst case would pass the cap. */
  reserve(
    model: string,
    label: string,
    estimatedInputTokens: number,
    maxOutputTokens: number,
  ): Reservation | null
  /** Replaces a reservation with the billed cost: priced usage, else the worst case. */
  settle(reservation: Reservation, usage: TokenUsage | undefined): LedgerEntry
}

export interface LedgerOptions {
  readonly capUsd: number
  readonly prices: Readonly<Record<string, ModelPrice>>
  /** Where the ledger persists; an existing file's spend is carried forward. */
  readonly filePath: string
}

/** Cost in US dollars, or null when the input or output count is missing. */
export function priceUsage(price: ModelPrice, usage: TokenUsage): number | null {
  if (usage.inputTokens === undefined || usage.outputTokens === undefined) return null
  return (
    (usage.inputTokens * price.inputPerMTok +
      usage.outputTokens * price.outputPerMTok +
      (usage.cacheWriteTokens ?? 0) * price.cacheWritePerMTok +
      (usage.cacheReadTokens ?? 0) * price.cacheReadPerMTok) /
    TOKENS_PER_MTOK
  )
}

function readLedgerFile(filePath: string): z.infer<typeof ledgerFileSchema> {
  if (!existsSync(filePath)) return { version: LEDGER_VERSION, spentUsd: 0, open: [], entries: [] }
  const parsed = ledgerFileSchema.safeParse(JSON.parse(readFileSync(filePath, 'utf8')))
  // Never fall back to zero spend: an unreadable ledger must stop the run.
  if (!parsed.success) throw new Error(`Unreadable spend ledger ${filePath}; refusing to run`)
  return parsed.data
}

export function openLedger(options: LedgerOptions): SpendLedger {
  const { capUsd, prices, filePath } = options
  const stored = readLedgerFile(filePath)
  // A reservation still open on disk belongs to a run that died mid-request:
  // the provider may have billed it, so it is charged at its worst case.
  const entries: LedgerEntry[] = [
    ...stored.entries,
    ...stored.open.map((open): LedgerEntry => ({
      id: open.id,
      model: open.model,
      label: open.label,
      costUsd: open.worstCaseUsd,
      basis: 'worst-case',
    })),
  ]
  let spentUsd = stored.spentUsd + stored.open.reduce((sum, open) => sum + open.worstCaseUsd, 0)
  const open = new Map<string, Reservation>()
  let nextId = entries.length + 1

  const reservedUsd = (): number =>
    [...open.values()].reduce((sum, reservation) => sum + reservation.worstCaseUsd, 0)

  function persist(): void {
    const body = { version: LEDGER_VERSION, capUsd, spentUsd, open: [...open.values()], entries }
    const tmpPath = `${filePath}.tmp`
    writeFileSync(tmpPath, JSON.stringify(body, null, 2))
    renameSync(tmpPath, filePath)
  }

  function priceOf(model: string): ModelPrice {
    const price = prices[model]
    if (!price) throw new Error(`No price entry for model ${model}`)
    return price
  }

  function worstCaseUsd(
    model: string,
    estimatedInputTokens: number,
    maxOutputTokens: number,
  ): number {
    const price = priceOf(model)
    // A cache write is the dearest way input can be billed, so reserve at it.
    const inputPerMTok = Math.max(price.inputPerMTok, price.cacheWritePerMTok)
    return (
      (estimatedInputTokens * inputPerMTok + maxOutputTokens * price.outputPerMTok) /
      TOKENS_PER_MTOK
    )
  }

  if (stored.open.length > 0) persist()

  return {
    capUsd,
    get spentUsd() {
      return spentUsd
    },
    get reservedUsd() {
      return reservedUsd()
    },
    get remainingUsd() {
      return capUsd - spentUsd - reservedUsd()
    },
    get entries() {
      return entries
    },
    worstCaseUsd,
    reserve(model, label, estimatedInputTokens, maxOutputTokens) {
      const worst = worstCaseUsd(model, estimatedInputTokens, maxOutputTokens)
      // The hard stop: nothing is sent unless its worst case still fits.
      if (spentUsd + reservedUsd() + worst > capUsd) return null
      const reservation: Reservation = { id: `r${nextId}`, model, label, worstCaseUsd: worst }
      nextId += 1
      open.set(reservation.id, reservation)
      persist()
      return reservation
    },
    settle(reservation, usage) {
      const priced = usage === undefined ? null : priceUsage(priceOf(reservation.model), usage)
      const entry: LedgerEntry = {
        id: reservation.id,
        model: reservation.model,
        label: reservation.label,
        costUsd: priced ?? reservation.worstCaseUsd,
        basis: priced === null ? 'worst-case' : 'usage',
        ...(usage === undefined ? {} : { usage }),
      }
      open.delete(reservation.id)
      spentUsd += entry.costUsd
      entries.push(entry)
      persist()
      return entry
    },
  }
}
