// #530: the cancelled-turn settle, driven directly. The chat route tests run it
// through the real AI SDK stream; here its own guards are reached one by one,
// the work.catch backstop included, which no route-level fault can reach.
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from 'vitest'
import {
  SRC,
  allFiles,
  descendants,
  dynamicSpecifier,
  parse,
  resolveSpecifier,
  staticSpecifier,
} from '../support/source-scan'

// Work handed to next/server's after(), held so a test can await it.
const { afterTasks } = vi.hoisted(() => ({ afterTasks: [] as unknown[] }))
vi.mock('next/server', () => ({ after: vi.fn((task: unknown) => afterTasks.push(task)) }))
vi.mock('@/lib/logger', () => ({ logger: { error: vi.fn(), info: vi.fn() } }))

import { after } from 'next/server'
import { DrizzleQueryError } from 'drizzle-orm/errors'
import { logger } from '@/lib/logger'
import {
  safeLogError,
  safeLogInfo,
  settleCancelledTurn,
  weighStep,
  weighUsage,
  type CancelledTurn,
  type CompletedStep,
} from '@/server/chat-settle'

// 1000 uncached input + 200 output: 1200 weighted.
const STEP_USAGE = { inputTokenDetails: { noCacheTokens: 1000 }, outputTokens: 200 }
const step = (finishReason = 'tool-calls', usage: object = STEP_USAGE): CompletedStep =>
  ({ usage, finishReason }) as unknown as CompletedStep

const SETTLE_FAILED = 'Cancelled-turn settle failed'
const AFTER_FAILED = 'Failed to register cancelled-turn settle with after()'
const STEP_UNWEIGHED = 'Failed to weigh a cancelled step — step not charged'

interface TurnSpies {
  readonly turn: CancelledTurn
  readonly bumpExpiry: Mock<() => Promise<void>>
  readonly settle: Mock<() => boolean>
  readonly storeCutOff: Mock<() => Promise<void>>
}

function cancelledTurn(overrides: Partial<CancelledTurn> = {}): TurnSpies {
  let settled = false
  const settle = vi.fn((): boolean => {
    if (settled) return false
    settled = true
    return true
  })
  const bumpExpiry = vi.fn(async (): Promise<void> => {})
  const storeCutOff = vi.fn(async (): Promise<void> => {})
  const turn: CancelledTurn = {
    settle,
    bumpExpiry,
    storeCutOff,
    cutStepChars: 0,
    tier: 'sonnet',
    multiplier: 1,
    modeName: 'advisor',
    ...overrides,
  }
  return { turn, bumpExpiry, settle, storeCutOff }
}

const errorLogs = (message: string): unknown[] =>
  vi
    .mocked(logger.error)
    .mock.calls.filter(([, msg]) => msg === message)
    .map(([fields]) => fields)
const usageLog = (): unknown =>
  vi.mocked(logger.info).mock.calls.find(([, msg]) => msg === 'chat token usage')?.[0]
// Unhandled rejections are reported on a later macrotask.
const nextMacrotask = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0))

// #894 ruling: a turn cut by its deadline is never charged. It stores a
// cut-off marker row instead, which a reload shows as "Cy was cut off" under
// the question; its Retry runs the turn again and is charged normally. The
// weighed usage is still logged, as the cost of a turn nobody paid for.
describe('settleCancelledTurn', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    afterTasks.length = 0
  })
  afterEach(() => {
    vi.mocked(logger.error).mockReset()
    vi.mocked(logger.info).mockReset()
  })

  it('logs the completed steps plus floor(chars / 4) output, at the multiplier, ceiled once, as not charged', async () => {
    const cached = {
      inputTokenDetails: { noCacheTokens: 1000, cacheReadTokens: 2 },
      outputTokens: 200,
    }
    // Each step 1200.2; 25 chars -> 6 tokens. (2400.4 + 6) x 2 = 4812.8 -> 4813.
    const { turn, bumpExpiry } = cancelledTurn({
      cutStepChars: 25,
      multiplier: 2,
      tier: 'opus',
    })
    const steps = [step('tool-calls', cached), step('tool-calls', cached)]
    expect(settleCancelledTurn(steps, turn)).toBeUndefined()
    await Promise.all(afterTasks)
    expect(bumpExpiry).toHaveBeenCalledTimes(1)
    expect(usageLog()).toEqual({
      completedStepUsage: [cached, cached],
      completedStepFinishReasons: ['tool-calls', 'tool-calls'],
      weighted: 4813,
      charged: false,
      tier: 'opus',
      mode: 'advisor',
      aborted: true,
      estimated: true,
      cutStepChars: 25,
      cutStepOutputTokens: 6,
    })
  })

  it('hands the log, the marker store and the bump to after() as one promise, before anything is awaited', async () => {
    const { turn, bumpExpiry, storeCutOff } = cancelledTurn()
    settleCancelledTurn([step()], turn)
    expect(after).toHaveBeenCalledTimes(1)
    expect(vi.mocked(after).mock.calls[0]![0]).toBeInstanceOf(Promise)
    await Promise.all(afterTasks)
    expect(storeCutOff).toHaveBeenCalledTimes(1)
    expect(bumpExpiry).toHaveBeenCalledTimes(1)
  })

  // The marker is stored before the bump ends the turn: the route's error part
  // waits on the turn's end, so a client that reloads on it finds the marker.
  it('stores the cut-off marker before it ends the turn (#894)', async () => {
    const { turn, bumpExpiry, storeCutOff } = cancelledTurn()
    settleCancelledTurn([step()], turn)
    await Promise.all(afterTasks)
    expect(storeCutOff.mock.invocationCallOrder[0]).toBeLessThan(
      bumpExpiry.mock.invocationCallOrder[0]!,
    )
  })

  it('a turn worth nothing stores its marker too, and is logged and bumped (#894)', async () => {
    const { turn, bumpExpiry, storeCutOff } = cancelledTurn({ cutStepChars: 3 })
    settleCancelledTurn([], turn)
    await Promise.all(afterTasks)
    expect(storeCutOff).toHaveBeenCalledTimes(1)
    expect(usageLog()).toMatchObject({ weighted: 0, cutStepChars: 3, cutStepOutputTokens: 0 })
    expect(bumpExpiry).toHaveBeenCalledTimes(1)
  })

  it('a turn already settled is neither logged, marked nor bumped', async () => {
    const { turn, bumpExpiry, settle, storeCutOff } = cancelledTurn()
    settle()
    settleCancelledTurn([step()], turn)
    await Promise.all(afterTasks)
    expect(after).not.toHaveBeenCalled()
    expect(storeCutOff).not.toHaveBeenCalled()
    expect(bumpExpiry).not.toHaveBeenCalled()
    expect(usageLog()).toBeUndefined()
  })

  it('a second settle of the same turn stores no second marker', async () => {
    const { turn, storeCutOff, bumpExpiry } = cancelledTurn()
    settleCancelledTurn([step()], turn)
    settleCancelledTurn([step()], turn)
    await Promise.all(afterTasks)
    expect(storeCutOff).toHaveBeenCalledTimes(1)
    expect(bumpExpiry).toHaveBeenCalledTimes(1)
  })

  // #360: the log names each completed step's finish reason, so an unpaid
  // (refused or failed) step can be told from a paid one.
  it.each(['content-filter', 'error'])(
    "a completed step that finished '%s' is not weighed, but its usage and finish reason are logged",
    async (finishReason) => {
      const { turn } = cancelledTurn()
      settleCancelledTurn([step(), step(finishReason)], turn)
      await Promise.all(afterTasks)
      expect(usageLog()).toMatchObject({
        weighted: 1200,
        completedStepUsage: [STEP_USAGE, STEP_USAGE],
        completedStepFinishReasons: ['tool-calls', finishReason],
      })
    },
  )

  it('a turn with no completed step logs no finish reasons', async () => {
    const { turn } = cancelledTurn({ cutStepChars: 8 })
    settleCancelledTurn([], turn)
    await Promise.all(afterTasks)
    expect(usageLog()).toMatchObject({ completedStepFinishReasons: [] })
  })

  it('a step whose usage cannot be weighed is logged by name, and the rest is still weighed', async () => {
    const { turn, bumpExpiry, storeCutOff } = cancelledTurn()
    settleCancelledTurn([step(), step('tool-calls', { outputTokens: 50 })], turn)
    await Promise.all(afterTasks)
    expect(errorLogs(STEP_UNWEIGHED)).toEqual([{ errorName: 'TypeError' }])
    expect(usageLog()).toMatchObject({ weighted: 1200 })
    expect(storeCutOff).toHaveBeenCalledTimes(1)
    expect(bumpExpiry).toHaveBeenCalledTimes(1)
  })

  it('a step whose usage cannot be read costs only the usage log line', async () => {
    const unreadable = {
      get usage(): never {
        throw new TypeError('usage unreadable: secret detail')
      },
      finishReason: 'content-filter',
    } as unknown as CompletedStep
    const { turn, bumpExpiry, storeCutOff } = cancelledTurn()
    settleCancelledTurn([step(), unreadable], turn)
    await Promise.all(afterTasks)
    expect(errorLogs('Failed to log chat token usage')).toEqual([{ errorName: 'TypeError' }])
    expect(storeCutOff).toHaveBeenCalledTimes(1)
    expect(bumpExpiry).toHaveBeenCalledTimes(1)
    expect(errorLogs(SETTLE_FAILED)).toEqual([])
  })

  // #530: the finish reason is read after the turn is marked settled, so a
  // throw there must not escape the settle: the turn weighs nothing, logged
  // by error name only, and the marker, the usage log and the bump still run.
  describe('a step whose finish reason cannot be read (#530)', () => {
    const REASON_UNREAD = "Failed to read a cancelled step's finish reason — turn not charged"
    const unreadableReason = (): CompletedStep =>
      ({
        usage: STEP_USAGE,
        get finishReason(): never {
          throw new TypeError('finish reason unreadable: secret detail')
        },
      }) as unknown as CompletedStep

    it('a turn with an unreadable step weighs nothing, and is still marked and bumped', async () => {
      const { turn, bumpExpiry, storeCutOff } = cancelledTurn({ cutStepChars: 8 })
      expect(() =>
        settleCancelledTurn([step(), unreadableReason(), step('content-filter')], turn),
      ).not.toThrow()
      await Promise.all(afterTasks)
      expect(storeCutOff).toHaveBeenCalledTimes(1)
      expect(errorLogs(REASON_UNREAD)).toEqual([{ errorName: 'TypeError' }])
      expect(errorLogs(STEP_UNWEIGHED)).toEqual([])
      expect(bumpExpiry).toHaveBeenCalledTimes(1)
      // Unread, the finish reasons are logged as null; the usage line stands.
      expect(usageLog()).toMatchObject({
        weighted: 0,
        completedStepUsage: [STEP_USAGE, STEP_USAGE, STEP_USAGE],
        completedStepFinishReasons: null,
      })
      expect(errorLogs('Failed to log chat token usage')).toEqual([])
      expect(errorLogs(SETTLE_FAILED)).toEqual([])
    })

    it('each finish reason is read once, for the weight and the log alike', async () => {
      let reads = 0
      const counted = {
        usage: STEP_USAGE,
        get finishReason(): string {
          reads++
          return 'tool-calls'
        },
      } as unknown as CompletedStep
      const { turn } = cancelledTurn()
      settleCancelledTurn([counted], turn)
      await Promise.all(afterTasks)
      expect(reads).toBe(1)
      expect(usageLog()).toMatchObject({
        weighted: 1200,
        completedStepFinishReasons: ['tool-calls'],
      })
    })

    it('the same turn with every reason readable is weighed as before', async () => {
      const { turn } = cancelledTurn({ cutStepChars: 8 })
      // 1200 for each paid step + 2 for the cut step's 8 chars.
      settleCancelledTurn([step(), step(), step('content-filter')], turn)
      await Promise.all(afterTasks)
      expect(usageLog()).toMatchObject({ weighted: 2402 })
      expect(errorLogs(REASON_UNREAD)).toEqual([])
    })

    it('a turn with an unreadable step settles once: a later settle does nothing', async () => {
      const { turn, bumpExpiry, settle, storeCutOff } = cancelledTurn({ cutStepChars: 8 })
      settleCancelledTurn([unreadableReason()], turn)
      settleCancelledTurn([step()], turn)
      await Promise.all(afterTasks)
      expect(settle).toHaveBeenCalledTimes(2)
      expect(settle.mock.results.map(({ value }) => value)).toEqual([true, false])
      expect(storeCutOff).toHaveBeenCalledTimes(1)
      expect(bumpExpiry).toHaveBeenCalledTimes(1)
      expect(after).toHaveBeenCalledTimes(1)
    })
  })

  it('an after() that throws is logged by name, and the marker and bump still run', async () => {
    vi.mocked(after).mockImplementationOnce(() => {
      throw new RangeError('after outside a request scope: secret detail')
    })
    const { turn, bumpExpiry, storeCutOff } = cancelledTurn()
    expect(() => settleCancelledTurn([step()], turn)).not.toThrow()
    await vi.waitFor(() => expect(bumpExpiry).toHaveBeenCalledTimes(1))
    expect(errorLogs(AFTER_FAILED)).toEqual([{ errorName: 'RangeError' }])
    expect(storeCutOff).toHaveBeenCalledTimes(1)
    expect(errorLogs(SETTLE_FAILED)).toEqual([])
  })

  // The backstop: the route's own marker store and bump never reject (#460,
  // #523), so only an injected one reaches it. When after() did not take the
  // work, nothing else holds the promise, so its rejection is handled and logged.
  describe('the work.catch backstop', () => {
    let unhandled: Mock<(reason: unknown) => void>
    beforeEach(() => {
      unhandled = vi.fn()
      process.on('unhandledRejection', unhandled)
    })
    afterEach(() => {
      process.off('unhandledRejection', unhandled)
    })
    const afterThrows = (): void => {
      vi.mocked(after).mockImplementationOnce(() => {
        throw new RangeError('after outside a request scope')
      })
    }

    it('a work that rejects after after() threw is logged by name, never unhandled', async () => {
      afterThrows()
      const bumpExpiry = vi.fn(() => Promise.reject(new EvalError('bump down: secret detail')))
      const { turn, storeCutOff } = cancelledTurn({ bumpExpiry })
      settleCancelledTurn([step()], turn)
      await vi.waitFor(() => expect(errorLogs(SETTLE_FAILED)).toEqual([{ errorName: 'EvalError' }]))
      expect(storeCutOff).toHaveBeenCalledTimes(1)
      expect(errorLogs(AFTER_FAILED)).toEqual([{ errorName: 'RangeError' }])
      await nextMacrotask()
      expect(unhandled).not.toHaveBeenCalled()
    })

    it('a marker store that rejects is caught there too', async () => {
      afterThrows()
      const storeCutOff = vi.fn(() => Promise.reject(new SyntaxError('store down')))
      const { turn } = cancelledTurn({ storeCutOff })
      settleCancelledTurn([step()], turn)
      await vi.waitFor(() =>
        expect(errorLogs(SETTLE_FAILED)).toEqual([{ errorName: 'SyntaxError' }]),
      )
      await nextMacrotask()
      expect(unhandled).not.toHaveBeenCalled()
    })

    it('a backstop whose error log throws as well leaves nothing unhandled', async () => {
      afterThrows()
      vi.mocked(logger.error).mockImplementation(() => {
        throw new EvalError('log transport down')
      })
      const bumpExpiry = vi.fn(() => Promise.reject(new Error('bump down')))
      const { turn } = cancelledTurn({ bumpExpiry })
      expect(() => settleCancelledTurn([step()], turn)).not.toThrow()
      await vi.waitFor(() => expect(bumpExpiry).toHaveBeenCalledTimes(1))
      await nextMacrotask()
      expect(vi.mocked(logger.error).mock.calls.map(([, msg]) => msg)).toEqual([
        AFTER_FAILED,
        SETTLE_FAILED,
      ])
      expect(unhandled).not.toHaveBeenCalled()
    })

    it('a work after() took is left to after(): the backstop logs nothing', async () => {
      const bumpExpiry = vi.fn(() => Promise.reject(new Error('bump down')))
      const { turn } = cancelledTurn({ bumpExpiry })
      settleCancelledTurn([step()], turn)
      await expect(afterTasks[0]).rejects.toThrow('bump down')
      await nextMacrotask()
      expect(errorLogs(SETTLE_FAILED)).toEqual([])
    })
  })
})

describe('the settle guards', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })
  afterEach(() => {
    vi.mocked(logger.error).mockReset()
    vi.mocked(logger.info).mockReset()
  })

  it('weighUsage weighs cache classes and output, before any multiplier', () => {
    expect(
      weighUsage({
        inputTokenDetails: { noCacheTokens: 100, cacheReadTokens: 10, cacheWriteTokens: 4 },
        outputTokens: 20,
      } as never),
    ).toBe(126)
    expect(weighUsage({ inputTokenDetails: {} } as never)).toBe(0)
  })

  it('weighStep weighs a step, or logs by name and returns 0', () => {
    expect(weighStep(step(), 'unused')).toBe(1200)
    expect(weighStep(step('stop', {}), 'Could not weigh')).toBe(0)
    expect(errorLogs('Could not weigh')).toEqual([{ errorName: 'TypeError' }])
  })

  it('safeLogError logs the error name and the ids, never the message', () => {
    safeLogError('Failed', new RangeError('secret detail'), { userId: 'u1' })
    expect(logger.error).toHaveBeenCalledWith({ errorName: 'RangeError', userId: 'u1' }, 'Failed')
  })

  it('safeLogError logs the driver error name of a drizzle-wrapped failure (#665)', () => {
    const wrapped = new DrizzleQueryError('select 1', [], new RangeError('driver failure'))
    safeLogError('Failed', wrapped, { userId: 'u1' })
    expect(logger.error).toHaveBeenCalledWith({ errorName: 'RangeError', userId: 'u1' }, 'Failed')
  })

  it('safeLogError swallows a logger that throws', () => {
    vi.mocked(logger.error).mockImplementation(() => {
      throw new Error('log down')
    })
    expect(() => safeLogError('Failed', new Error('x'))).not.toThrow()
  })

  it('safeLogInfo logs the fields it builds, and a throw from them by name', () => {
    safeLogInfo('fine', () => ({ a: 1 }))
    expect(logger.info).toHaveBeenCalledWith({ a: 1 }, 'fine')
    safeLogInfo('broken', () => {
      throw new TypeError('unreadable: secret detail')
    })
    expect(errorLogs('Failed to log broken')).toEqual([{ errorName: 'TypeError' }])
  })
})

// Plain server-only: never 'use server' (every export would be a client-callable
// endpoint) and never client-reachable. The chat route is its one importer.
describe('the chat-settle module boundary', () => {
  const MODULE = path.join(SRC, 'server', 'chat-settle.ts')
  // The turn every caller shares; a route reaches the settle through it alone.
  const TURN_MODULES = ['-answer', '-inputs', '-run', ''].map((part) =>
    path.join(SRC, 'server', `chat-turn${part}.ts`),
  )

  it('opens with no directive', () => {
    const [first] = parse(MODULE, readFileSync(MODULE, 'utf8')).statements
    expect(first?.getText()).not.toMatch(/^['"]use (?:server|client)['"]/)
  })

  it('is imported by the shared chat turn only', () => {
    const importers = allFiles.filter((file) =>
      descendants(parse(file, readFileSync(file, 'utf8'))).some((node) => {
        const specifier = staticSpecifier(node) ?? dynamicSpecifier(node)
        return specifier !== null && resolveSpecifier(file, specifier).includes(MODULE)
      }),
    )
    expect(importers.sort()).toEqual(TURN_MODULES.sort())
  })
})
