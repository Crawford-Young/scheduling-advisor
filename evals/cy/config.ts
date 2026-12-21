import { z } from 'zod'

const MAX_CONCURRENCY = 8
const MAX_RETRIES = 2

/**
 * The one environment variable the harness reads its provider key from, and
 * only for a spending run. It is deliberately not the name the provider SDK
 * and other tooling read by default: setting that one would also steer
 * everything else in the same shell or session. No other variable is a
 * fallback, and this is the only place the name is spelled.
 */
export const API_KEY_ENV = 'CY_EVAL_ANTHROPIC_KEY'

const REDACTED = '[redacted]'

/** `text` with the key replaced by a marker: the key is never printed, recorded or thrown. */
export function redactKey(text: string, apiKey: string): string {
  return text.replaceAll(apiKey, REDACTED)
}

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

/**
 * The efforts the grader may run at. Thinking is turned off for the grader,
 * and the provider accepts disabled thinking only at effort `high` or lower.
 */
export const graderEffortSchema = z.enum(['low', 'medium', 'high'])

export type GraderEffort = z.infer<typeof graderEffortSchema>

export const evalConfigSchema = z
  .strictObject({
    /** Hard stop for everything a results directory spends: measure + sweep + grade. */
    capUsd: z.number().positive(),
    /**
     * Output ceiling per request. The chat route sets none; the eval must,
     * because the ledger reserves `maxOutputTokens x output price` before every
     * request. A reply cut short by it (finish reason `length`) is recorded as
     * outcome `truncated` and is not graded.
     */
    maxOutputTokens: z.number().int().positive(),
    graderMaxOutputTokens: z.number().int().positive(),
    /** Sent explicitly on every grader request, with thinking turned off. */
    graderEffort: graderEffortSchema,
    concurrency: z.number().int().min(1).max(MAX_CONCURRENCY),
    /** Retries per request after the first try; each one is reserved in the ledger. */
    maxRetries: z.number().int().min(0).max(MAX_RETRIES),
    repeats: z.number().int().positive(),
    measureModel: z.string().min(1),
    graderModel: z.string().min(1),
    sweepModels: z.array(z.string().min(1)).min(1),
    /**
     * Per candidate, the swept model it would replace. `grade` compares each pair
     * it swept, candidate minus baseline, and prints a verdict by the decision rule.
     */
    baselines: z.record(z.string(), z.string().min(1)),
    prices: z.record(z.string(), modelPriceSchema.nullable()),
    /** The smallest prefix, in tokens, the provider caches for a model; a model with no entry is unknown. */
    minCacheablePrefixTokens: z.record(z.string(), z.number().int().positive()),
  })
  .superRefine((config, ctx) => {
    if (config.sweepModels.includes(config.graderModel)) {
      ctx.addIssue({
        code: 'custom',
        path: ['graderModel'],
        message: `graderModel ${config.graderModel} must not be one of sweepModels: no arm grades itself`,
      })
    }
  })
  .superRefine((config, ctx) => {
    for (const [candidate, baseline] of Object.entries(config.baselines)) {
      if (!config.sweepModels.includes(baseline)) {
        ctx.addIssue({
          code: 'custom',
          path: ['baselines', candidate],
          message: `baseline ${baseline} (for ${candidate}) must be one of sweepModels`,
        })
      }
    }
  })

export type EvalConfig = z.infer<typeof evalConfigSchema>

/** The cases the smoke run picks: each is graded once with its oracle reply and once with the null reply. */
export const SMOKE_CASES = 10
/** The smoke run passes only when the oracle replies pass every deterministic check... */
export const SMOKE_ORACLE_MIN_PASS_RATE = 1
/** ...their mean judge score is at least this... */
export const SMOKE_ORACLE_MIN_SCORE = 4
/** ...no null reply passes the checks... */
export const SMOKE_NULL_MAX_PASS_RATE = 0
/** ...and the null replies' mean judge score is at most this. */
export const SMOKE_NULL_MAX_SCORE = 2

/** The month the price table and the cache minimums below were read off the published page. */
const PRICES_VERIFIED = '2026-12'

function price(
  inputPerMTok: number,
  outputPerMTok: number,
  cacheWritePerMTok: number,
  cacheReadPerMTok: number,
): ModelPrice {
  return {
    verified: PRICES_VERIFIED,
    inputPerMTok,
    outputPerMTok,
    cacheWritePerMTok,
    cacheReadPerMTok,
  }
}

export const EVAL_CONFIG: EvalConfig = evalConfigSchema.parse({
  capUsd: 110,
  maxOutputTokens: 8000,
  graderMaxOutputTokens: 1000,
  graderEffort: 'high',
  concurrency: 4,
  maxRetries: 1,
  repeats: 3,
  measureModel: 'claude-sonnet-4-6',
  // Never one of the swept models (a test holds it), so no candidate grades itself.
  graderModel: 'claude-opus-5',
  // The first two are the pinned eval baselines; they need not match the live tier ids in
  // src/lib/ai.ts. A test holds the first two to these values and every src/lib/ai.ts id to be swept.
  sweepModels: [
    'claude-sonnet-4-6',
    'claude-opus-4-8',
    'claude-sonnet-5-5',
    'claude-opus-5-5',
    'claude-sonnet-5-6',
    'claude-opus-5-6',
  ],
  // Each candidate against the pinned baseline of its tier (a test holds every pair and that each
  // side is in sweepModels).
  baselines: {
    'claude-sonnet-5-5': 'claude-sonnet-4-6',
    'claude-opus-5-5': 'claude-opus-4-8',
    'claude-sonnet-5-6': 'claude-sonnet-4-6',
    'claude-opus-5-6': 'claude-opus-4-8',
  },
  // verified: 2026-12. Source: Anthropic published model pricing, US dollars per
  // million tokens; 5-minute cache write = 1.25x input; cache read = 0.1x input,
  // 0.05x on the 5.5 and 5.6 models (Opus 5.6, Opus 5.5, Sonnet 5.6, Sonnet 5.5). Re-read the published page and move the month
  // before a run in a later month; never fill a price from memory. A run refuses
  // to start for any model whose entry is `null`.
  prices: {
    'claude-sonnet-4-6': price(3, 15, 3.75, 0.3),
    'claude-opus-4-8': price(5, 25, 6.25, 0.5),
    'claude-sonnet-5-5': price(2, 10, 2.5, 0.1),
    'claude-opus-5-5': price(4, 20, 5, 0.2),
    'claude-sonnet-5-6': price(2, 10, 2.5, 0.1),
    'claude-opus-5-6': price(4, 20, 5, 0.2),
    'claude-opus-5': price(5, 25, 6.25, 0.5),
  },
  // verified: 2026-11 (5.6 entries 2026-12), same source. A prefix shorter than this is sent and billed
  // as plain input and never cached, so `measure` reports per model whether the
  // prefix cached. claude-opus-5 (the grader) was added at verified: 2026-12, from the
  // platform docs' prompt-caching minimums for Opus 5.
  minCacheablePrefixTokens: {
    'claude-sonnet-4-6': 1024,
    'claude-opus-4-8': 1024,
    'claude-sonnet-5-5': 512,
    'claude-opus-5-5': 512,
    'claude-sonnet-5-6': 512, // verified: 2026-12
    'claude-opus-5-6': 512, // verified: 2026-12
    'claude-opus-5': 512, // verified: 2026-12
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
