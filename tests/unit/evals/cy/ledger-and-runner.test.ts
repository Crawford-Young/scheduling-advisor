// @vitest-environment node
import './no-fsync'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, it, expect } from 'vitest'
import {
  openLedger,
  priceUsage,
  type SpendLedger,
  type TokenUsage,
} from '../../../../evals/cy/ledger'
import {
  EvalRequestError,
  MAX_CONSECUTIVE_FAILURES,
  runTasks,
  type EvalClient,
  type EvalTask,
  type ModelResponse,
} from '../../../../evals/cy/runner'
import {
  EVAL_CONFIG,
  evalConfigSchema,
  requirePrices,
  type ModelPrice,
} from '../../../../evals/cy/config'
import type { ModelRequest } from '../../../../evals/cy/request'

// One US dollar per token in every class but cache reads, so costs read as token counts.
const PRICE: ModelPrice = {
  verified: '2031-01',
  inputPerMTok: 1_000_000,
  outputPerMTok: 1_000_000,
  cacheWritePerMTok: 2_000_000,
  cacheReadPerMTok: 100_000,
}
const CAP = 10
const MICRO = 1_000_000
// Worst case per request: 1 estimated input token at the cache-write price (2) + 3 output = 5.
const REQUEST: ModelRequest = {
  model: 'model-a',
  instructions: [],
  messages: [{ role: 'user', content: 'hi' }],
  tools: {},
  maxOutputTokens: 3,
  estimatedInputTokens: 1,
}
const WORST = 5
const USAGE: TokenUsage = {
  inputTokens: 1,
  outputTokens: 1,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
}
const ACTUAL = 2

function ledgerFile(): string {
  return path.join(mkdtempSync(path.join(tmpdir(), 'cy-ledger-')), 'ledger.json')
}

function ledgerAt(filePath: string, capUsd = CAP): SpendLedger {
  return openLedger({ capUsd, prices: { 'model-a': PRICE }, filePath })
}

function tasks(count: number): EvalTask[] {
  return Array.from({ length: count }, (_, i) => ({
    key: `t${i}`,
    meta: { caseId: `c${i}` },
    request: REQUEST,
  }))
}

function response(usage: TokenUsage | undefined): ModelResponse {
  return { text: 'ok', toolCalls: [], finishReason: 'stop', rawFinishReason: 'end_turn', usage }
}

interface FakeClient extends EvalClient {
  calls: number
}

/** A fake model client; `guard` runs on every send to check the ledger invariant in flight. */
function fakeClient(
  reply: (call: number) => Promise<ModelResponse>,
  guard: () => void = () => undefined,
): FakeClient {
  const fake: FakeClient = {
    calls: 0,
    send: async () => {
      fake.calls += 1
      guard()
      return reply(fake.calls)
    },
  }
  return fake
}

describe('priceUsage', () => {
  it('prices each token class at its own rate', () => {
    expect(
      priceUsage(PRICE, {
        inputTokens: 3,
        outputTokens: 2,
        cacheReadTokens: 10,
        cacheWriteTokens: 1,
      }),
    ).toBeCloseTo(3 + 2 + 1 + 2)
  })

  it('counts absent cache classes as zero but will not price a missing input or output', () => {
    const partial = { cacheReadTokens: undefined, cacheWriteTokens: undefined }
    expect(priceUsage(PRICE, { ...partial, inputTokens: 1, outputTokens: 1 })).toBe(2)
    expect(priceUsage(PRICE, { ...partial, inputTokens: undefined, outputTokens: 1 })).toBeNull()
    expect(priceUsage(PRICE, { ...partial, inputTokens: 1, outputTokens: undefined })).toBeNull()
  })
})

describe('spend cap: the run stops', () => {
  it('sends no request once the next worst case would pass the cap', async () => {
    const ledger = ledgerAt(ledgerFile())
    const client = fakeClient(async () => response(USAGE))
    const outcome = await runTasks({
      tasks: tasks(10),
      client,
      ledger,
      concurrency: 1,
      maxRetries: 0,
    })
    // 2, 4, 6 spent; a fourth request would need 6 + 5 = 11 > 10.
    expect(client.calls).toBe(3)
    expect(outcome.sent).toBe(3)
    expect(outcome.records.map((r) => r.key)).toEqual(['t0', 't1', 't2'])
    expect(outcome.stoppedByCap).toBe(true)
    expect(ledger.spentUsd).toBe(3 * ACTUAL)
    expect(ledger.spentUsd).toBeLessThanOrEqual(CAP)
  })

  it('finishes a run that fits under the cap', async () => {
    const ledger = ledgerAt(ledgerFile())
    const seen: string[] = []
    const outcome = await runTasks({
      tasks: tasks(2),
      client: fakeClient(async () => response(USAGE)),
      ledger,
      concurrency: 4,
      maxRetries: 0,
      onRecord: (record) => seen.push(record.key),
    })
    expect(outcome.stoppedByCap).toBe(false)
    expect(seen.sort()).toEqual(['t0', 't1'])
    expect(outcome.records[0]).toMatchObject({
      model: 'model-a',
      attempts: 1,
      meta: { caseId: 'c0' },
    })
    expect(outcome.records[0]!.response?.usage).toEqual(USAGE)
    expect(outcome.records[0]!.latencyMs).toBeGreaterThanOrEqual(0)
  })

  it('keeps in-flight requests together under the cap when running concurrently', async () => {
    const ledger = ledgerAt(ledgerFile())
    const release: Array<() => void> = []
    let peak = 0
    const client = fakeClient(
      () => new Promise<ModelResponse>((resolve) => release.push(() => resolve(response(USAGE)))),
      () => {
        peak = Math.max(peak, ledger.spentUsd + ledger.reservedUsd)
        expect(ledger.spentUsd + ledger.reservedUsd).toBeLessThanOrEqual(CAP)
      },
    )
    const run = runTasks({ tasks: tasks(6), client, ledger, concurrency: 4, maxRetries: 0 })
    await Promise.resolve()
    // Four workers, but only two worst cases (5 + 5) fit under 10: two requests in flight.
    expect(client.calls).toBe(2)
    expect(ledger.reservedUsd).toBe(2 * WORST)
    while (release.length > 0 || ledger.reservedUsd > 0) {
      release.shift()?.()
      await new Promise((resolve) => setImmediate(resolve))
    }
    const outcome = await run
    // After 2 + 2 spent a third fits (4 + 5); a fourth would need 6 + 5.
    expect(client.calls).toBe(3)
    expect(outcome.stoppedByCap).toBe(true)
    expect(peak).toBe(CAP)
    expect(ledger.spentUsd).toBe(3 * ACTUAL)
    expect(ledger.spentUsd).toBeLessThanOrEqual(CAP)
  })

  it('counts earlier spend when a run is resumed from the persisted ledger', async () => {
    const filePath = ledgerFile()
    const first = fakeClient(async () => response(USAGE))
    const firstLedger = ledgerAt(filePath)
    await runTasks({
      tasks: tasks(10),
      client: first,
      ledger: firstLedger,
      concurrency: 1,
      maxRetries: 0,
    })
    expect(first.calls).toBe(3)
    firstLedger.close()

    const resumed = ledgerAt(filePath)
    expect(resumed.spentUsd).toBe(3 * ACTUAL)
    const second = fakeClient(async () => response(USAGE))
    const outcome = await runTasks({
      tasks: tasks(10),
      client: second,
      ledger: resumed,
      concurrency: 2,
      maxRetries: 0,
    })
    expect(second.calls).toBe(0)
    expect(outcome.stoppedByCap).toBe(true)
    expect(resumed.spentUsd).toBeLessThanOrEqual(CAP)
  })

  it('charges the reserved worst case when a response reports no usage', async () => {
    const ledger = ledgerAt(ledgerFile())
    const client = fakeClient(async (call) =>
      response(call === 1 ? undefined : { ...USAGE, outputTokens: undefined }),
    )
    const outcome = await runTasks({
      tasks: tasks(10),
      client,
      ledger,
      concurrency: 1,
      maxRetries: 0,
    })
    expect(client.calls).toBe(2)
    expect(ledger.spentUsd).toBe(2 * WORST)
    expect(ledger.spentUsd).toBeLessThanOrEqual(CAP)
    expect(ledger.entries.map((e) => e.basis)).toEqual(['worst-case', 'worst-case'])
    expect(outcome.stoppedByCap).toBe(true)
  })

  it('keeps the reservation for a failed request and reserves every retry', async () => {
    const ledger = ledgerAt(ledgerFile())
    const client = fakeClient(async () => {
      throw new Error('upstream 529')
    })
    const outcome = await runTasks({
      tasks: tasks(10),
      client,
      ledger,
      concurrency: 1,
      maxRetries: 1,
    })
    // Task 0: first try (5) + one retry (5) reach the cap; nothing else is sent.
    expect(client.calls).toBe(2)
    expect(ledger.spentUsd).toBe(2 * WORST)
    expect(ledger.spentUsd).toBeLessThanOrEqual(CAP)
    expect(outcome.records).toHaveLength(1)
    expect(outcome.records[0]).toMatchObject({ key: 't0', attempts: 2, error: 'upstream 529' })
    expect(outcome.stoppedByCap).toBe(true)
  })

  it('settles a failed request to its usage when the error proves what was billed', async () => {
    // 2 + 5 + 2 = 9 needs room for a last worst case of 5 on top of 7.
    const ledger = ledgerAt(ledgerFile(), 2 * CAP)
    const client = fakeClient(async (call) => {
      if (call === 1) throw new EvalRequestError('cut off', USAGE)
      if (call === 2) throw 'not an error object'
      return response(USAGE)
    })
    const outcome = await runTasks({
      tasks: tasks(1),
      client,
      ledger,
      concurrency: 1,
      maxRetries: 2,
    })
    expect(client.calls).toBe(3)
    expect(ledger.entries.map((e) => e.costMicroUsd / MICRO)).toEqual([ACTUAL, WORST, ACTUAL])
    expect(outcome.records[0]).toMatchObject({ attempts: 3 })
    expect(outcome.records[0]!.error).toBeUndefined()
    expect(outcome.stoppedByCap).toBe(false)
  })

  it('records the message of a failure that is not an Error object', async () => {
    const ledger = ledgerAt(ledgerFile())
    const client = fakeClient(async () => {
      throw 'connection reset'
    })
    const outcome = await runTasks({
      tasks: tasks(1),
      client,
      ledger,
      concurrency: 1,
      maxRetries: 0,
    })
    expect(outcome.records).toHaveLength(1)
    expect(outcome.records[0]).toMatchObject({ attempts: 1, error: 'connection reset' })
    expect(outcome.records[0]!.response).toBeUndefined()
    expect(ledger.spentUsd).toBe(WORST)
  })

  it('stops a task whose retry no longer fits, leaving it unrecorded for a resume', async () => {
    const ledger = ledgerAt(ledgerFile(), 7)
    const client = fakeClient(async () => {
      throw new Error('boom')
    })
    const outcome = await runTasks({
      tasks: tasks(1),
      client,
      ledger,
      concurrency: 1,
      maxRetries: 2,
    })
    expect(client.calls).toBe(1)
    expect(outcome.records).toEqual([])
    expect(outcome.stoppedByCap).toBe(true)
  })
})

describe('circuit breaker: the run stops on consecutive failures', () => {
  // Room for every request of every test here: the cap is never what stops these runs.
  const ROOMY_CAP = 1000

  function failing(message = 'model not found'): FakeClient {
    return fakeClient(async () => {
      throw new Error(message)
    })
  }

  it('stops after 3 consecutive failed requests by default and leaves the rest unsent', async () => {
    const ledger = ledgerAt(ledgerFile(), ROOMY_CAP)
    const client = failing()

    const outcome = await runTasks({
      tasks: tasks(10),
      client,
      ledger,
      concurrency: 1,
      maxRetries: 0,
    })

    expect(MAX_CONSECUTIVE_FAILURES).toBe(3)
    expect(client.calls).toBe(3)
    expect(outcome.sent).toBe(3)
    expect(outcome.records.map((r) => r.key)).toEqual(['t0', 't1', 't2'])
    expect(outcome.records.every((r) => r.error === 'model not found')).toBe(true)
    expect(outcome.stoppedByFailures).toBe(true)
    expect(outcome.stoppedByCap).toBe(false)
    // Each failure is charged its full reservation; the breaker bounds how many there are.
    expect(ledger.spentUsd).toBe(3 * WORST)
  })

  it('counts a retry as a request: the task in flight when it trips is recorded as failed', async () => {
    const client = failing()

    const outcome = await runTasks({
      tasks: tasks(10),
      client,
      ledger: ledgerAt(ledgerFile(), ROOMY_CAP),
      concurrency: 1,
      maxRetries: 1,
    })

    expect(client.calls).toBe(3)
    expect(outcome.records).toHaveLength(2)
    expect(outcome.records[0]).toMatchObject({ key: 't0', attempts: 2, error: 'model not found' })
    // Its retry is never sent: the run is already over.
    expect(outcome.records[1]).toMatchObject({ key: 't1', attempts: 1, error: 'model not found' })
    expect(outcome.stoppedByFailures).toBe(true)
  })

  it('resets the count on a success, so scattered failures never stop the run', async () => {
    // Two failures, then a success, over and over.
    const client = fakeClient(async (call) => {
      if (call % 3 !== 0) throw new Error('flaky')
      return response(USAGE)
    })

    const outcome = await runTasks({
      tasks: tasks(9),
      client,
      ledger: ledgerAt(ledgerFile(), ROOMY_CAP),
      concurrency: 1,
      maxRetries: 0,
    })

    expect(client.calls).toBe(9)
    expect(outcome.records).toHaveLength(9)
    expect(outcome.records.filter((r) => r.error !== undefined)).toHaveLength(6)
    expect(outcome.stoppedByFailures).toBe(false)
    expect(outcome.stoppedByCap).toBe(false)
  })

  it('takes the limit as an option', async () => {
    const client = failing()

    const outcome = await runTasks({
      tasks: tasks(10),
      client,
      ledger: ledgerAt(ledgerFile(), ROOMY_CAP),
      concurrency: 1,
      maxRetries: 0,
      maxConsecutiveFailures: 1,
    })

    expect(client.calls).toBe(1)
    expect(outcome.stoppedByFailures).toBe(true)
  })

  it('records the requests already in flight when it trips and starts no other', async () => {
    const client = failing()
    const seen: string[] = []

    const outcome = await runTasks({
      tasks: tasks(10),
      client,
      ledger: ledgerAt(ledgerFile(), ROOMY_CAP),
      concurrency: 4,
      maxRetries: 0,
      onRecord: (record) => seen.push(record.key),
    })

    // Four workers each sent one request before the first failure came back: the
    // fourth fails after the breaker tripped and is still recorded.
    expect(client.calls).toBe(4)
    expect(seen.sort()).toEqual(['t0', 't1', 't2', 't3'])
    expect(outcome.records.every((r) => r.error !== undefined)).toBe(true)
    expect(outcome.stoppedByFailures).toBe(true)
    expect(outcome.stoppedByCap).toBe(false)
  })

  it('reports a clean run as not stopped', async () => {
    const outcome = await runTasks({
      tasks: tasks(2),
      client: fakeClient(async () => response(USAGE)),
      ledger: ledgerAt(ledgerFile(), ROOMY_CAP),
      concurrency: 1,
      maxRetries: 0,
    })
    expect(outcome.stoppedByFailures).toBe(false)
  })
})

describe('ledger', () => {
  it('refuses a model with no price and reports what remains', () => {
    const ledger = ledgerAt(ledgerFile())
    expect(() => ledger.reserve('unpriced', 'x', 1, 1)).toThrow(/no price.*unpriced/i)
    expect(ledger.remainingUsd).toBe(CAP)
    expect(ledger.worstCaseUsd('model-a', 1, 3)).toBe(WORST)
  })

  it('counts a reservation left open by a crashed run as spent', () => {
    const filePath = ledgerFile()
    const crashed = ledgerAt(filePath)
    expect(crashed.reserve('model-a', 'in flight', 1, 3)).not.toBeNull()
    const persisted = JSON.parse(readFileSync(filePath, 'utf8')) as { open: unknown[] }
    expect(persisted.open).toHaveLength(1)
    crashed.close()
    const reopened = ledgerAt(filePath)
    expect(reopened.spentUsd).toBe(WORST)
    expect(reopened.reservedUsd).toBe(0)
    expect(reopened.entries.at(-1)).toMatchObject({ basis: 'worst-case', label: 'in flight' })
  })

  it('refuses to start from a ledger file it cannot read', () => {
    const filePath = ledgerFile()
    writeFileSync(filePath, '{"spentUsd":"lots"}')
    expect(() => ledgerAt(filePath)).toThrow(/ledger/i)
  })
})

describe('config', () => {
  it('ships the published per-million-token prices, read in 2026-12', () => {
    const row = (input: number, output: number, cacheWrite: number, cacheRead: number) => ({
      verified: '2026-12',
      inputPerMTok: input,
      outputPerMTok: output,
      cacheWritePerMTok: cacheWrite,
      cacheReadPerMTok: cacheRead,
    })
    expect(EVAL_CONFIG.prices).toEqual({
      'claude-sonnet-4-6': row(3, 15, 3.75, 0.3),
      'claude-opus-4-8': row(5, 25, 6.25, 0.5),
      'claude-sonnet-5-5': row(2, 10, 2.5, 0.1),
      'claude-opus-5-5': row(4, 20, 5, 0.2),
      'claude-sonnet-5-6': row(2, 10, 2.5, 0.1),
      'claude-opus-5-6': row(4, 20, 5, 0.2),
      'claude-opus-5': row(5, 25, 6.25, 0.5),
    })
    // The grader is one of the priced rows, and every model a run needs has a price.
    expect(EVAL_CONFIG.graderModel).toBe('claude-opus-5')
    expect(() =>
      requirePrices(EVAL_CONFIG, [
        ...EVAL_CONFIG.sweepModels,
        EVAL_CONFIG.measureModel,
        EVAL_CONFIG.graderModel,
      ]),
    ).not.toThrow()
  })

  it('grades with a model that is never one of the swept candidates', () => {
    expect(EVAL_CONFIG.sweepModels).not.toContain(EVAL_CONFIG.graderModel)
  })

  it('refuses a config whose grader is a sweep model, or whose baseline is not swept', () => {
    expect(() => evalConfigSchema.parse(EVAL_CONFIG)).not.toThrow()

    const graderSwept = {
      ...EVAL_CONFIG,
      sweepModels: [...EVAL_CONFIG.sweepModels, EVAL_CONFIG.graderModel],
    }
    expect(() => evalConfigSchema.parse(graderSwept)).toThrow(
      `graderModel ${EVAL_CONFIG.graderModel} must not be one of sweepModels`,
    )

    const unswept = { ...EVAL_CONFIG, baselines: { 'claude-opus-5-5': 'claude-haiku-9' } }
    expect(() => evalConfigSchema.parse(unswept)).toThrow(
      'baseline claude-haiku-9 (for claude-opus-5-5) must be one of sweepModels',
    )
  })

  it('turns thinking off for the grader at an effort the provider accepts it at', () => {
    // Disabled thinking is accepted only at effort high or lower.
    expect(['low', 'medium', 'high']).toContain(EVAL_CONFIG.graderEffort)
    expect(EVAL_CONFIG.graderEffort).toBe('high')
    expect(EVAL_CONFIG.graderMaxOutputTokens).toBe(1000)
  })

  it('holds each price to the published ratios: cache write 1.25x input, cache read 0.1x, or 0.05x on the 5.5 and 5.6 models', () => {
    for (const [model, price] of Object.entries(EVAL_CONFIG.prices)) {
      const readRatio = /-5-[56]$/.test(model) ? 0.05 : 0.1
      expect(price!.cacheWritePerMTok).toBeCloseTo(price!.inputPerMTok * 1.25)
      expect(price!.cacheReadPerMTok).toBeCloseTo(price!.inputPerMTok * readRatio)
    }
  })

  it('records the smallest prefix each model will cache', () => {
    expect(EVAL_CONFIG.minCacheablePrefixTokens).toEqual({
      'claude-sonnet-4-6': 1024,
      'claude-opus-4-8': 1024,
      'claude-sonnet-5-5': 512,
      'claude-opus-5-5': 512,
      'claude-sonnet-5-6': 512,
      'claude-opus-5-6': 512,
      'claude-opus-5': 512,
    })
  })

  it('still refuses to start for a model whose price is null', () => {
    const config = {
      ...EVAL_CONFIG,
      prices: { ...EVAL_CONFIG.prices, 'claude-sonnet-5-5': null, 'claude-opus-5-5': null },
    }
    expect(() => requirePrices(config, config.sweepModels)).toThrow(
      /No price entry for: claude-sonnet-5-5, claude-opus-5-5/,
    )
  })

  it('returns the prices of the models asked for once they are filled in', () => {
    const config = { ...EVAL_CONFIG, prices: { ...EVAL_CONFIG.prices, 'model-a': PRICE } }
    expect(requirePrices(config, ['model-a', 'model-a'])).toEqual({ 'model-a': PRICE })
  })

  it('sweeps every model the app runs today plus the two baselines and four candidates, under a 110 dollar cap', () => {
    const appModels = readFileSync(path.resolve(__dirname, '../../../../src/lib/ai.ts'), 'utf8')
    const appModelIds = [...appModels.matchAll(/anthropic\('([^']+)'\)/g)].map((match) => match[1])
    expect(appModelIds).toHaveLength(2)
    for (const id of appModelIds) expect(EVAL_CONFIG.sweepModels).toContain(id)
    const [sonnet, opus, ...candidates] = EVAL_CONFIG.sweepModels
    expect([sonnet, opus]).toEqual(['claude-sonnet-4-6', 'claude-opus-4-8'])
    expect(candidates).toEqual([
      'claude-sonnet-5-5',
      'claude-opus-5-5',
      'claude-sonnet-5-6',
      'claude-opus-5-6',
    ])
    expect(EVAL_CONFIG.capUsd).toBe(110)
    expect(EVAL_CONFIG.repeats).toBe(3)
  })

  it('names, for each candidate, the swept baseline it would replace', () => {
    expect(EVAL_CONFIG.baselines).toEqual({
      'claude-sonnet-5-5': 'claude-sonnet-4-6',
      'claude-opus-5-5': 'claude-opus-4-8',
      'claude-sonnet-5-6': 'claude-sonnet-4-6',
      'claude-opus-5-6': 'claude-opus-4-8',
    })
    for (const [candidate, baseline] of Object.entries(EVAL_CONFIG.baselines)) {
      expect(EVAL_CONFIG.sweepModels).toContain(candidate)
      expect(EVAL_CONFIG.sweepModels).toContain(baseline)
      expect(candidate).not.toBe(baseline)
    }
  })

  it('caps output at 8000 tokens per turn and 1000 per grade', () => {
    expect(EVAL_CONFIG.maxOutputTokens).toBe(8000)
    expect(EVAL_CONFIG.graderMaxOutputTokens).toBe(1000)
  })
})
