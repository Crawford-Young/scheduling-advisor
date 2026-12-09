import { z } from 'zod'

const MAX_CONCURRENCY = 8
const MAX_RETRIES = 2

export const modelPriceSchema = z.strictObject({
  /** The month these four numbers were read off the provider's price page. */
  verified: z.string().regex(/^\d{4}-\d{2}$/),
  /** US dollars per million tokens, by token class. */
  inputPerMTok: z.number().positive(),
  outputPerMTok: z.number().positive(),
  cacheWritePerMTok: z.number().positive(),
  cacheReadPerMTok: z.number().positive(),
})

export type ModelPrice = z.infer<typeof modelPriceSchema>

export const evalConfigSchema = z.strictObject({
  /** Hard stop for everything a results directory spends: measure + sweep + grade. */
  capUsd: z.number().positive(),
  /**
   * Output ceiling per request. The chat route sets none; the eval must,
   * because the ledger reserves `maxOutputTokens x output price` before every
   * request. A reply cut short by it is recorded with finish reason `length`.
   */
  maxOutputTokens: z.number().int().positive(),
  graderMaxOutputTokens: z.number().int().positive(),
  concurrency: z.number().int().min(1).max(MAX_CONCURRENCY),
  /** Retries per request after the first try; each one is reserved in the ledger. */
  maxRetries: z.number().int().min(0).max(MAX_RETRIES),
  repeats: z.number().int().positive(),
  measureModel: z.string().min(1),
  graderModel: z.string().min(1),
  sweepModels: z.array(z.string().min(1)).min(1),
  prices: z.record(z.string(), modelPriceSchema.nullable()),
})

export type EvalConfig = z.infer<typeof evalConfigSchema>

export const EVAL_CONFIG: EvalConfig = evalConfigSchema.parse({
  capUsd: 100,
  maxOutputTokens: 8000,
  graderMaxOutputTokens: 1000,
  concurrency: 4,
  maxRetries: 1,
  repeats: 3,
  measureModel: 'claude-sonnet-4-6',
  graderModel: 'claude-opus-4-8',
  // The first two are the ids in src/lib/ai.ts (a test holds them to it).
  sweepModels: ['claude-sonnet-4-6', 'claude-opus-4-8', 'claude-sonnet-5-5', 'claude-opus-5-5'],
  // PRICES MUST BE CHECKED AGAINST THE PROVIDER'S PUBLISHED PRICE PAGE BEFORE A RUN.
  // Replace each `null` with the four per-million-token prices read from that
  // page and the month you read them, e.g.
  //   { verified: 'YYYY-MM', inputPerMTok: 0, outputPerMTok: 0, cacheWritePerMTok: 0, cacheReadPerMTok: 0 }
  // Never fill these from memory. A run refuses to start for any model left `null`.
  prices: {
    'claude-sonnet-4-6': null,
    'claude-opus-4-8': null,
    'claude-sonnet-5-5': null,
    'claude-opus-5-5': null,
  },
})

/** The price of every model in `models`, or an error naming the ones with no entry. */
export function requirePrices(
  config: EvalConfig,
  models: readonly string[],
): Record<string, ModelPrice> {
  const wanted = [...new Set(models)]
  const missing = wanted.filter((model) => !config.prices[model])
  if (missing.length > 0) {
    throw new Error(
      `No price entry for: ${missing.join(', ')}. Fill evals/cy/config.ts from the provider's published price page first.`,
    )
  }
  return Object.fromEntries(wanted.map((model) => [model, config.prices[model]!]))
}
