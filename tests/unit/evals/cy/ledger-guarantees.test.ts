// @vitest-environment node
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, it, expect } from 'vitest'
import {
  openLedger,
  priceUsage,
  readLedger,
  usageProblem,
  type SpendLedger,
  type TokenUsage,
} from '../../../../evals/cy/ledger'
import { acquireLock } from '../../../../evals/cy/lock'
import {
  MAX_CONSECUTIVE_FAILURES,
  runTasks,
  type EvalClient,
  type EvalTask,
} from '../../../../evals/cy/runner'
import type { ModelPrice } from '../../../../evals/cy/config'
import type { ModelRequest } from '../../../../evals/cy/request'

// One US dollar per token in every class but cache reads, so costs read as token counts.
const PRICE: ModelPrice = {
  verified: '2031-01',
  inputPerMTok: 1_000_000,
  outputPerMTok: 1_000_000,
  cacheWritePerMTok: 2_000_000,
  cacheReadPerMTok: 100_000,
}
const MICRO = 1_000_000
const CAP = 10
// Worst case: 1 estimated input token at the cache-write price (2) + 3 output = 5.
const REQUEST: ModelRequest = {
  model: 'm',
  instructions: [],
  messages: [],
  tools: {},
  maxOutputTokens: 3,
  estimatedInputTokens: 1,
}
const WORST = 5
const OWNER = { pid: 4242, startedAt: '2031-03-17T09:00:00.000Z' }

function dir(): string {
  return mkdtempSync(path.join(tmpdir(), 'cy-guarantee-'))
}

function ledgerAt(filePath: string, capUsd = CAP, price = PRICE): SpendLedger {
  return openLedger({ capUsd, prices: { m: price }, filePath })
}

function usage(inputTokens: number, outputTokens = 3): TokenUsage {
  return { inputTokens, outputTokens, cacheReadTokens: 0, cacheWriteTokens: 0 }
}

function tasks(count: number): EvalTask[] {
  return Array.from({ length: count }, (_, i) => ({ key: `t${i}`, meta: {}, request: REQUEST }))
}

function clientReporting(report: (call: number) => TokenUsage): EvalClient & { calls: number } {
  const client = {
    calls: 0,
    send: async () => {
      client.calls += 1
      return {
        text: 'ok',
        toolCalls: [],
        finishReason: 'stop',
        rawFinishReason: undefined,
        usage: report(client.calls),
      }
    },
  }
  return client
}

function stored(filePath: string): Record<string, unknown> {
  return JSON.parse(readFileSync(filePath, 'utf8')) as Record<string, unknown>
}

describe('usage that cannot be priced is charged the full reservation', () => {
  it.each([
    ['NaN', Number.NaN],
    ['infinite', Number.POSITIVE_INFINITY],
    ['negative', -4],
    ['fractional', 1.5],
  ])('treats a %s token count as missing usage', (_name, count) => {
    expect(priceUsage(PRICE, usage(count))).toBeNull()
    expect(priceUsage(PRICE, { ...usage(1), cacheReadTokens: count })).toBeNull()
    expect(usageProblem(usage(count))).toMatch(/inputTokens/)
  })

  it('names why a usage was not priced, and accepts a sound one', () => {
    expect(usageProblem(undefined)).toBe('no usage reported')
    expect(usageProblem({ ...usage(1), outputTokens: undefined })).toMatch(/outputTokens/)
    expect(usageProblem(usage(1))).toBeNull()
    expect(priceUsage(PRICE, usage(1))).toBe(4)
  })

  it('keeps the cap when a response reports NaN usage (probe P1)', async () => {
    const file = path.join(dir(), 'ledger.json')
    const ledger = ledgerAt(file)
    const client = clientReporting((call) => usage(call === 1 ? Number.NaN : 1))

    const outcome = await runTasks({
      tasks: tasks(50),
      client,
      ledger,
      concurrency: 1,
      maxRetries: 0,
    })

    // The NaN request is charged its reservation (5); one more (4) fits; a third does not.
    expect(client.calls).toBe(2)
    expect(ledger.spentUsd).toBe(WORST + 4)
    expect(outcome.stoppedByCap).toBe(true)
    expect(ledger.entries[0]).toMatchObject({ basis: 'worst-case', costMicroUsd: WORST * MICRO })
    expect(ledger.entries[0]!.reason).toMatch(/inputTokens/)
    ledger.close()
    // What was written can be read back: no NaN reached the file.
    expect(readLedger({ capUsd: CAP, prices: { m: PRICE }, filePath: file }).spentUsd).toBe(9)
  })

  it('never lowers the spend for negative usage (probe P2)', async () => {
    const ledger = ledgerAt(path.join(dir(), 'ledger.json'))
    const client = clientReporting(() => usage(-4))

    await runTasks({ tasks: tasks(50), client, ledger, concurrency: 1, maxRetries: 0 })

    expect(client.calls).toBe(2)
    expect(ledger.spentUsd).toBe(2 * WORST)
  })
})

describe('cap arithmetic', () => {
  it('refuses a reservation whose worst case is not a number', () => {
    const ledger = ledgerAt(path.join(dir(), 'ledger.json'))

    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, -1, 0.5]) {
      expect(ledger.reserve('m', 'x', bad, 3)).toBeNull()
      expect(ledger.reserve('m', 'x', 1, bad)).toBeNull()
    }
    expect(ledger.reservedUsd).toBe(0)
  })

  it('refuses to open with a cap that is not a positive number', () => {
    for (const bad of [Number.NaN, 0, -1, Number.POSITIVE_INFINITY]) {
      expect(() => ledgerAt(path.join(dir(), 'ledger.json'), bad)).toThrow(/cap/i)
    }
  })

  it('holds money in whole micro-dollars, so tenths add up exactly (probe P6)', () => {
    const tenth: ModelPrice = {
      ...PRICE,
      inputPerMTok: 100_000,
      cacheWritePerMTok: 100_000,
      outputPerMTok: 100_000,
    }
    const file = path.join(dir(), 'ledger.json')
    const ledger = ledgerAt(file, 0.3, tenth)

    expect(ledger.reserve('m', 'a', 0, 1)).not.toBeNull()
    expect(ledger.reserve('m', 'b', 0, 2)).not.toBeNull()
    // 0.1 + 0.2 is exactly the cap; one more micro-dollar is past it.
    expect(ledger.reservedUsd).toBe(0.3)
    expect(ledger.remainingUsd).toBe(0)
    expect(ledger.reserve('m', 'c', 0, 1)).toBeNull()
    expect(stored(file)).toMatchObject({ capMicroUsd: 300_000, spentMicroUsd: 0 })
  })

  it('rounds a price and a cost up to the next micro-dollar, never down', () => {
    const fine: ModelPrice = {
      ...PRICE,
      inputPerMTok: 0.3,
      cacheWritePerMTok: 0.3,
      cacheReadPerMTok: 0.03,
    }
    const ledger = ledgerAt(path.join(dir(), 'ledger.json'), CAP, fine)

    // 1 token at 0.3 micro-dollars is charged as 1 micro-dollar.
    expect(ledger.worstCaseUsd('m', 1, 0)).toBe(1 / MICRO)
    expect(ledger.worstCaseUsd('m', 10, 0)).toBe(3 / MICRO)
  })

  it('reserves input at the dearest input class, cache read included', () => {
    const odd: ModelPrice = { ...PRICE, cacheReadPerMTok: 9_000_000 }
    const ledger = ledgerAt(path.join(dir(), 'ledger.json'), 100, odd)

    expect(ledger.worstCaseUsd('m', 1, 0)).toBe(9)
  })

  it('stops counting a settled request towards the in-flight margin of a later hold', () => {
    const ledger = ledgerAt(path.join(dir(), 'ledger.json'))
    // No draw, so the whole worst case (5) is reserved above any planned share.
    const reservation = ledger.reserve('m', 't1', 1, 3)!
    ledger.settle(reservation, usage(1))
    // 4 spent: a margin of 6 fills the cap exactly, one of 7 is a dollar over it.
    const SPENT = 4

    expect(ledger.spentUsd).toBe(SPENT)
    expect(ledger.holdBlock('c1', 0, 0, (CAP - SPENT + 1) * MICRO)).toBe(false)
    expect(ledger.holdBlock('c1', 0, 0, (CAP - SPENT) * MICRO)).toBe(true)
  })
})

describe('a bill above its reservation stops the run', () => {
  it('records the real bill, sends nothing more and reports it apart from the cap (probe P3)', async () => {
    const ledger = ledgerAt(path.join(dir(), 'ledger.json'), 100)
    // Reserved 5; billed 6 input + 3 output = 9.
    const client = clientReporting(() => usage(6))

    const outcome = await runTasks({
      tasks: tasks(4),
      client,
      ledger,
      concurrency: 1,
      maxRetries: 0,
    })

    expect(client.calls).toBe(1)
    expect(outcome.overrun).toMatchObject({
      label: 't0',
      costMicroUsd: 9 * MICRO,
      reservedMicroUsd: WORST * MICRO,
      overReservation: true,
    })
    expect(outcome.stoppedByCap).toBe(false)
    expect(outcome.records).toHaveLength(1)
    expect(ledger.spentUsd).toBe(9)
    // The ledger itself refuses from here on, whoever asks.
    expect(ledger.reserve('m', 'later', 1, 3)).toBeNull()
  })

  it('settles the requests already in flight and starts no other', async () => {
    const ledger = ledgerAt(path.join(dir(), 'ledger.json'), 100)
    const client = clientReporting(() => usage(6))

    const outcome = await runTasks({
      tasks: tasks(6),
      client,
      ledger,
      concurrency: 2,
      maxRetries: 0,
    })

    expect(client.calls).toBe(2)
    expect(ledger.reservedUsd).toBe(0)
    expect(outcome.overrun).toBeDefined()
  })

  it('reports no overrun for a clean run', async () => {
    const ledger = ledgerAt(path.join(dir(), 'ledger.json'), 100)

    const outcome = await runTasks({
      tasks: tasks(2),
      client: clientReporting(() => usage(1)),
      ledger,
      concurrency: 1,
      maxRetries: 0,
    })

    expect(outcome.overrun).toBeUndefined()
  })
})

describe('a bill above its reservation blocks the results directory', () => {
  const BLOCK = { reason: 'billed above its reservation', entryId: 'r1' }

  /** Opens a ledger, lets one request be billed 9 against its reservation of 5, and closes it. */
  function overrunIn(filePath: string): void {
    const ledger = ledgerAt(filePath, 100)
    ledger.settle(ledger.reserve('m', 'first', 1, 3)!, usage(6))
    ledger.close()
  }

  it('writes a marker naming the entry, and a second ledger on the file reserves nothing', () => {
    const filePath = path.join(dir(), 'ledger.json')
    const first = ledgerAt(filePath, 100)
    expect(first.blocked).toBeUndefined()
    first.settle(first.reserve('m', 'first', 1, 3)!, usage(6))
    expect(first.blocked).toEqual(BLOCK)
    expect(stored(filePath).blocked).toEqual(BLOCK)
    first.close()

    // A later run, in a new process as far as the ledger can tell: 91 of the cap is left.
    const second = ledgerAt(filePath, 100)
    expect(second.remainingUsd).toBe(91)
    expect(second.blocked).toEqual(BLOCK)
    expect(second.reserve('m', 'later', 1, 3)).toBeNull()
    second.close()

    // Opening and closing did not clear it, and a dry run sees it too.
    expect(stored(filePath).blocked).toEqual(BLOCK)
    expect(readLedger({ capUsd: 100, prices: { m: PRICE }, filePath }).blocked).toEqual(BLOCK)
  })

  it('reserves again only after a person removes the marker from the file', () => {
    const filePath = path.join(dir(), 'ledger.json')
    overrunIn(filePath)
    const { blocked, ...rest } = stored(filePath)
    expect(blocked).toEqual(BLOCK)
    writeFileSync(filePath, JSON.stringify(rest))

    const cleared = ledgerAt(filePath, 100)
    expect(cleared.blocked).toBeUndefined()
    expect(cleared.spentUsd).toBe(9)
    expect(cleared.reserve('m', 'later', 1, 3)).not.toBeNull()
    cleared.close()
  })

  it('keeps the marker of the first bill when a second one comes in over', () => {
    const filePath = path.join(dir(), 'ledger.json')
    const ledger = ledgerAt(filePath, 100)
    const one = ledger.reserve('m', 'one', 1, 3)!
    const two = ledger.reserve('m', 'two', 1, 3)!
    ledger.settle(two, usage(6))
    ledger.settle(one, usage(7))
    ledger.close()

    expect(stored(filePath).blocked).toEqual({ ...BLOCK, entryId: 'r2' })
  })

  it('keeps the marker through the settles and the cap change of a later run', () => {
    const filePath = path.join(dir(), 'ledger.json')
    overrunIn(filePath)

    // A lower cap makes the later run rewrite the file on open.
    ledgerAt(filePath, 50).close()

    expect(stored(filePath)).toMatchObject({ capMicroUsd: 50 * MICRO, blocked: BLOCK })
  })

  it.each([true, null, 'r1', {}, { reason: 'x' }, { entryId: 'r1' }, { reason: 1, entryId: 'r1' }])(
    'refuses a file whose marker is %j rather than read it as no block',
    (blocked) => {
      const filePath = path.join(dir(), 'ledger.json')
      overrunIn(filePath)
      writeFileSync(filePath, JSON.stringify({ ...stored(filePath), blocked }))

      expect(() => ledgerAt(filePath, 100)).toThrow(/Unreadable spend ledger/)
      expect(() => readLedger({ capUsd: 100, prices: { m: PRICE }, filePath })).toThrow(
        /Unreadable spend ledger/,
      )
    },
  )

  it('does not block a clean run', () => {
    const filePath = path.join(dir(), 'ledger.json')
    const ledger = ledgerAt(filePath, 100)
    ledger.settle(ledger.reserve('m', 'fine', 1, 3)!, usage(1))
    ledger.close()

    expect(stored(filePath)).not.toHaveProperty('blocked')
  })
})

describe('one spending run per results directory', () => {
  it('refuses a second ledger on the same file while the first is open (probe P4)', () => {
    const file = path.join(dir(), 'ledger.json')
    const first = openLedger({
      capUsd: CAP,
      prices: { m: PRICE },
      filePath: file,
      lockOwner: OWNER,
    })

    expect(() => ledgerAt(file)).toThrow(
      `Another run holds ${file}.lock (pid 4242, started 2031-03-17T09:00:00.000Z). If that process is no longer running, delete ${file}.lock and run again.`,
    )

    first.close()
    expect(existsSync(`${file}.lock`)).toBe(false)
    const second = ledgerAt(file)
    expect(second.reserve('m', 'x', 1, 3)).not.toBeNull()
    second.close()
    // Closing twice is harmless.
    second.close()
  })

  it('names the lock file even when its content is not readable', () => {
    const file = path.join(dir(), 'ledger.json')
    writeFileSync(`${file}.lock`, 'not json')

    expect(() => ledgerAt(file)).toThrow(`Another run holds ${file}.lock (pid unknown`)
  })

  it('fails on a lock it cannot create, without claiming another run holds it', () => {
    const missing = path.join(dir(), 'absent', 'ledger.json.lock')

    expect(() => acquireLock(missing, OWNER)).toThrow(/ENOENT/)
  })

  it('reads without the lock and without writing', () => {
    const file = path.join(dir(), 'ledger.json')
    const options = { capUsd: CAP, prices: { m: PRICE }, filePath: file }

    expect(readLedger(options).spentUsd).toBe(0)
    expect(existsSync(file)).toBe(false)

    const open = ledgerAt(file)
    open.reserve('m', 'x', 1, 3)
    const before = readFileSync(file, 'utf8')
    // A reader works while a run holds the lock, counts the open reservation, changes nothing.
    const view = readLedger(options)
    expect(view.spentUsd).toBe(WORST)
    expect(view.worstCaseUsd('m', 1, 3)).toBe(WORST)
    expect(readFileSync(file, 'utf8')).toBe(before)
    expect(existsSync(`${file}.tmp`)).toBe(false)
  })
})

describe('ledger file integrity', () => {
  const entry = { id: 'r1', model: 'm', label: 'x', costMicroUsd: 99 * MICRO, basis: 'usage' }
  const base = { version: 2, capMicroUsd: CAP * MICRO, spentMicroUsd: 0, open: [], entries: [] }

  it('refuses a file whose spent total disagrees with its entries (probe P5)', () => {
    const file = path.join(dir(), 'ledger.json')
    writeFileSync(file, JSON.stringify({ ...base, entries: [entry] }))

    expect(() => ledgerAt(file)).toThrow(/spentMicroUsd 0 .* entries add up to 99000000/)
    // The refusal released the lock it took.
    expect(existsSync(`${file}.lock`)).toBe(false)
  })

  it.each([
    ['truncated', '{"version":2,"spentMicroUsd":3,"open":[],"entr'],
    ['empty', ''],
    ['negative spent', JSON.stringify({ ...base, spentMicroUsd: -5 })],
    [
      'overflowing spent',
      '{"version":2,"capMicroUsd":1,"spentMicroUsd":1e999,"open":[],"entries":[]}',
    ],
    ['fractional spent', JSON.stringify({ ...base, spentMicroUsd: 0.5 })],
    ['string spent', JSON.stringify({ ...base, spentMicroUsd: '0' })],
    ['missing spent', JSON.stringify({ ...base, spentMicroUsd: undefined })],
    ['missing cap', JSON.stringify({ ...base, capMicroUsd: undefined })],
    ['earlier version', JSON.stringify({ version: 1, spentUsd: 0, open: [], entries: [] })],
    [
      'negative open',
      JSON.stringify({
        ...base,
        open: [{ id: 'r1', model: 'm', label: 'x', worstCaseMicroUsd: -9 }],
      }),
    ],
    ['array', '[]'],
  ])('refuses a %s ledger file', (_name, body) => {
    const file = path.join(dir(), 'ledger.json')
    writeFileSync(file, body)

    expect(() => ledgerAt(file)).toThrow(`Unreadable spend ledger ${file}; refusing to run`)
    expect(() => readLedger({ capUsd: CAP, prices: { m: PRICE }, filePath: file })).toThrow(
      /Unreadable spend ledger/,
    )
  })

  it('refuses a missing ledger beside results an earlier run left', () => {
    const results = dir()
    const options = {
      capUsd: CAP,
      prices: { m: PRICE },
      filePath: path.join(results, 'ledger.json'),
      resultsFiles: ['turns.jsonl', 'grades.jsonl'],
    }
    expect(readLedger(options).spentUsd).toBe(0)
    writeFileSync(path.join(results, 'grades.jsonl'), '')

    expect(() => readLedger(options)).toThrow(/ledger\.json is missing but grades\.jsonl exists/)
    expect(() => openLedger(options)).toThrow(/is missing but grades\.jsonl exists/)
  })

  it('keeps the lowest cap the directory has ever run under', () => {
    const file = path.join(dir(), 'ledger.json')
    const low = ledgerAt(file, 6)
    expect(stored(file)).toMatchObject({ capMicroUsd: 6 * MICRO })
    low.close()

    // A later run asking for more is held to the stored cap.
    const later = ledgerAt(file, CAP)
    expect(later.capUsd).toBe(6)
    expect(later.reserve('m', 'a', 1, 3)).not.toBeNull()
    expect(later.reserve('m', 'b', 1, 3)).toBeNull()
    later.close()

    // A later run asking for less lowers it again.
    const lower = ledgerAt(file, 4)
    expect(lower.capUsd).toBe(4)
    lower.close()
    expect(readLedger({ capUsd: CAP, prices: { m: PRICE }, filePath: file }).capUsd).toBe(4)
  })

  it('charges a reservation left open by a dead run and says why', () => {
    const file = path.join(dir(), 'ledger.json')
    const crashed = ledgerAt(file)
    crashed.reserve('m', 'in-flight', 1, 3)
    crashed.close()

    const resumed = ledgerAt(file)

    expect(resumed.spentUsd).toBe(WORST)
    expect(resumed.entries[0]).toMatchObject({
      label: 'in-flight',
      basis: 'worst-case',
      reason: 'left open by an earlier run',
    })
    expect(stored(file)).toMatchObject({ spentMicroUsd: WORST * MICRO, open: [] })
  })
})

describe('a retry refused for budget is final for the run', () => {
  const IN_FLIGHT_MS = 20

  it('is not started again by another worker from a sibling share of the hold', async () => {
    const ledger = ledgerAt(path.join(dir(), 'ledger.json'), 3 * WORST)
    // One attempt held per task, and no free budget beside the hold.
    expect(ledger.holdBlock('c1', 0, 3 * WORST * MICRO, 0)).toBe(true)
    const draw = {
      kind: 'grading' as const,
      label: 'c1',
      plannedMicroUsd: WORST * MICRO,
      releaseUnused: false,
      firstAttemptOnly: true,
    }
    let calls = 0
    // The first request fails at once; the second is still in flight when the
    // first one's retry is refused, so the other worker is free to take more.
    const client: EvalClient = {
      send: async () => {
        calls += 1
        if (calls === 1) throw new Error('overloaded')
        if (calls === 2) await new Promise((resolve) => setTimeout(resolve, IN_FLIGHT_MS))
        return {
          text: 'ok',
          toolCalls: [],
          finishReason: 'stop',
          rawFinishReason: undefined,
          usage: usage(1),
        }
      },
    }

    const outcome = await runTasks({
      tasks: ['t1', 't2', 't3'].map((key) => ({ key, meta: {}, request: REQUEST, draw })),
      client,
      ledger,
      concurrency: 2,
      maxRetries: 1,
    })

    // t1 was sent once and its retry not at all; t2 and t3 were each paid from their own share.
    expect(ledger.entries.map((entry) => entry.label).sort()).toEqual(['t1', 't2', 't3'])
    expect(outcome.sent).toBe(3)
    expect(outcome.retriesNotSent).toBe(1)
    expect(outcome.stoppedByCap).toBe(true)
    // The worker refused t1's retry goes on to t3 while t2 is still in flight.
    expect(outcome.records.map(({ key, attempts }) => [key, attempts])).toEqual([
      ['t3', 1],
      ['t2', 1],
    ])
    expect(ledger.spentUsd).toBeLessThanOrEqual(ledger.capUsd)
  })

  it('gives back the refused task its own unused turns share, and no sibling loses its share', async () => {
    const PLANNED = 4
    const ATTEMPTS = 2
    const TASKS = 2
    const filePath = path.join(dir(), 'ledger.json')
    // Every attempt of both turns held, and one dollar free: a retry needs the gap of
    // its worst case (5) over its plan (4), which t1's failed first attempt used up.
    const ledger = ledgerAt(filePath, TASKS * ATTEMPTS * PLANNED + 1)
    expect(ledger.holdBlock('c1', TASKS * ATTEMPTS * PLANNED * MICRO, 0, 0)).toBe(true)
    const draw = { kind: 'turns' as const, label: 'c1', plannedMicroUsd: PLANNED * MICRO }
    let heldAtSecond: unknown
    let calls = 0
    const client: EvalClient = {
      send: async () => {
        calls += 1
        if (calls === 1) throw new Error('overloaded')
        heldAtSecond = stored(filePath).holds
        return {
          text: 'ok',
          toolCalls: [],
          finishReason: 'stop',
          rawFinishReason: undefined,
          usage: usage(1),
        }
      },
    }

    const outcome = await runTasks({
      tasks: ['t1', 't2'].map((key) => ({
        key,
        meta: {},
        request: REQUEST,
        draw: { ...draw, releaseUnused: true },
      })),
      client,
      ledger,
      concurrency: 1,
      maxRetries: ATTEMPTS - 1,
    })

    expect(outcome.retriesNotSent).toBe(1)
    expect(outcome.records.map(({ key }) => key)).toEqual(['t2'])
    // While t2 was out: t1 had given back its one unused attempt, t2 had drawn one and kept its retry.
    expect(heldAtSecond).toEqual([{ kind: 'turns', label: 'c1', microUsd: PLANNED * MICRO }])
    expect(stored(filePath).holds).toBeUndefined()
  })
})

describe('the circuit breaker reports its own limit', () => {
  function failing(): EvalClient {
    return {
      send: async () => {
        throw new Error('down')
      },
    }
  }

  it.each([
    ['the default', undefined, MAX_CONSECUTIVE_FAILURES],
    ['a limit passed in', 2, 2],
  ])('names %s as the limit the run used', async (_name, limit, expected) => {
    const ledger = ledgerAt(path.join(dir(), 'ledger.json'), 100)

    const outcome = await runTasks({
      tasks: tasks(9),
      client: failing(),
      ledger,
      concurrency: 1,
      maxRetries: 0,
      ...(limit === undefined ? {} : { maxConsecutiveFailures: limit }),
    })

    expect(outcome.stoppedByFailures).toBe(true)
    expect(outcome.failureLimit).toBe(expected)
    expect(outcome.sent).toBe(expected)
  })
})
