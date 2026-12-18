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
const NOT_CHARGED = 'chat turn not charged: no reply row stored'
const CONVERSATION_ID = 'c0ffee00-0000-4000-8000-000000000001'

interface TurnSpies {
  readonly turn: CancelledTurn
  readonly charge: Mock<(total: number) => Promise<void>>
  readonly bumpExpiry: Mock<() => Promise<void>>
  readonly settle: Mock<() => boolean>
  readonly storeEmptyReply: Mock<() => Promise<boolean>>
}

function cancelledTurn(overrides: Partial<CancelledTurn> = {}): TurnSpies {
  let settled = false
  const settle = vi.fn((): boolean => {
    if (settled) return false
    settled = true
    return true
  })
  const charge = vi.fn(async (): Promise<void> => {})
  const bumpExpiry = vi.fn(async (): Promise<void> => {})
  const storeEmptyReply = vi.fn(async (): Promise<boolean> => true)
  const turn: CancelledTurn = {
    settle,
    charge,
    bumpExpiry,
    storeEmptyReply,
    conversationId: CONVERSATION_ID,
    cutStepChars: 0,
    tier: 'sonnet',
    multiplier: 1,
    modeName: 'advisor',
    ...overrides,
  }
  return { turn, charge, bumpExpiry, settle, storeEmptyReply }
}

const errorLogs = (message: string): unknown[] =>
  vi
    .mocked(logger.error)
    .mock.calls.filter(([, msg]) => msg === message)
    .map(([fields]) => fields)
const usageLog = (): unknown =>
  vi.mocked(logger.info).mock.calls.find(([, msg]) => msg === 'chat token usage')?.[0]
const infoLogs = (message: string): unknown[] =>
  vi
    .mocked(logger.info)
    .mock.calls.filter(([, msg]) => msg === message)
    .map(([fields]) => fields)
// Unhandled rejections are reported on a later macrotask.
const nextMacrotask = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0))

describe('settleCancelledTurn', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    afterTasks.length = 0
  })
  afterEach(() => {
    vi.mocked(logger.error).mockReset()
    vi.mocked(logger.info).mockReset()
  })

  it('charges the completed steps plus floor(chars / 4) output, at the multiplier, ceiled once', async () => {
    const cached = {
      inputTokenDetails: { noCacheTokens: 1000, cacheReadTokens: 2 },
      outputTokens: 200,
    }
    // Each step 1200.2; 25 chars -> 6 tokens. (2400.4 + 6) x 2 = 4812.8 -> 4813.
    const { turn, charge, bumpExpiry } = cancelledTurn({
      cutStepChars: 25,
      multiplier: 2,
      tier: 'opus',
    })
    const steps = [step('tool-calls', cached), step('tool-calls', cached)]
    expect(settleCancelledTurn(steps, turn)).toBeUndefined()
    await Promise.all(afterTasks)
    expect(charge).toHaveBeenCalledTimes(1)
    expect(charge).toHaveBeenCalledWith(4813)
    expect(bumpExpiry).toHaveBeenCalledTimes(1)
    expect(usageLog()).toEqual({
      completedStepUsage: [cached, cached],
      weighted: 4813,
      tier: 'opus',
      mode: 'advisor',
      refused: false,
      failed: false,
      aborted: true,
      estimated: true,
      cutStepChars: 25,
      cutStepOutputTokens: 6,
    })
  })

  it('hands the log, charge and bump to after() as one promise, before anything is awaited', async () => {
    const { turn, charge, bumpExpiry } = cancelledTurn()
    settleCancelledTurn([step()], turn)
    expect(after).toHaveBeenCalledTimes(1)
    expect(vi.mocked(after).mock.calls[0]![0]).toBeInstanceOf(Promise)
    await Promise.all(afterTasks)
    expect(charge).toHaveBeenCalledWith(1200)
    expect(bumpExpiry).toHaveBeenCalledTimes(1)
  })

  // #894: a charged cut turn stores the empty reply row a charged tool-only
  // turn does (#886), so readResentTurn finds it answered and its Retry is
  // refused rather than run and charged a second time.
  it('a charged turn stores its empty reply row before it is charged (#894)', async () => {
    const { turn, charge, bumpExpiry, storeEmptyReply } = cancelledTurn()
    settleCancelledTurn([step()], turn)
    await Promise.all(afterTasks)
    expect(storeEmptyReply).toHaveBeenCalledTimes(1)
    expect(charge).toHaveBeenCalledWith(1200)
    expect(storeEmptyReply.mock.invocationCallOrder[0]).toBeLessThan(
      charge.mock.invocationCallOrder[0]!,
    )
    expect(bumpExpiry).toHaveBeenCalledTimes(1)
    expect(infoLogs(NOT_CHARGED)).toEqual([])
  })

  it('a turn whose empty row cannot be stored is not charged, but logged and bumped (#894)', async () => {
    const storeEmptyReply = vi.fn(async (): Promise<boolean> => false)
    const { turn, charge, bumpExpiry } = cancelledTurn({ storeEmptyReply, cutStepChars: 40 })
    settleCancelledTurn([step()], turn)
    await Promise.all(afterTasks)
    expect(storeEmptyReply).toHaveBeenCalledTimes(1)
    expect(charge).not.toHaveBeenCalled()
    expect(infoLogs(NOT_CHARGED)).toEqual([{ conversationId: CONVERSATION_ID }])
    expect(usageLog()).toMatchObject({ weighted: 1210 })
    expect(bumpExpiry).toHaveBeenCalledTimes(1)
  })

  it('a turn already settled is neither charged, logged nor bumped', async () => {
    const { turn, charge, bumpExpiry, settle, storeEmptyReply } = cancelledTurn()
    settle()
    settleCancelledTurn([step()], turn)
    await Promise.all(afterTasks)
    expect(after).not.toHaveBeenCalled()
    expect(storeEmptyReply).not.toHaveBeenCalled()
    expect(charge).not.toHaveBeenCalled()
    expect(bumpExpiry).not.toHaveBeenCalled()
    expect(usageLog()).toBeUndefined()
  })

  it('a second settle of the same turn charges nothing more', async () => {
    const { turn, charge } = cancelledTurn()
    settleCancelledTurn([step()], turn)
    settleCancelledTurn([step()], turn)
    await Promise.all(afterTasks)
    expect(charge).toHaveBeenCalledTimes(1)
  })

  it('a turn worth nothing is not charged, but its usage is logged and its expiry bumped', async () => {
    const { turn, charge, bumpExpiry, storeEmptyReply } = cancelledTurn({ cutStepChars: 3 })
    settleCancelledTurn([], turn)
    await Promise.all(afterTasks)
    expect(charge).not.toHaveBeenCalled()
    // Nothing charged, so nothing stored: its Retry runs the turn again.
    expect(storeEmptyReply).not.toHaveBeenCalled()
    expect(infoLogs(NOT_CHARGED)).toEqual([])
    expect(usageLog()).toMatchObject({ weighted: 0, cutStepChars: 3, cutStepOutputTokens: 0 })
    expect(bumpExpiry).toHaveBeenCalledTimes(1)
  })

  it.each(['content-filter', 'error'])(
    "a completed step that finished '%s' is not charged, but its usage is logged",
    async (finishReason) => {
      const { turn, charge } = cancelledTurn()
      settleCancelledTurn([step(), step(finishReason)], turn)
      await Promise.all(afterTasks)
      expect(charge).toHaveBeenCalledWith(1200)
      expect(usageLog()).toMatchObject({ completedStepUsage: [STEP_USAGE, STEP_USAGE] })
    },
  )

  it('a step whose usage cannot be weighed is logged by name, and the rest is still charged', async () => {
    const { turn, charge, bumpExpiry } = cancelledTurn()
    settleCancelledTurn([step(), step('tool-calls', { outputTokens: 50 })], turn)
    await Promise.all(afterTasks)
    expect(errorLogs(STEP_UNWEIGHED)).toEqual([{ errorName: 'TypeError' }])
    expect(charge).toHaveBeenCalledWith(1200)
    expect(bumpExpiry).toHaveBeenCalledTimes(1)
  })

  it('a step whose usage cannot be read costs only the usage log line', async () => {
    const unreadable = {
      get usage(): never {
        throw new TypeError('usage unreadable: secret detail')
      },
      finishReason: 'content-filter',
    } as unknown as CompletedStep
    const { turn, charge, bumpExpiry } = cancelledTurn()
    settleCancelledTurn([step(), unreadable], turn)
    await Promise.all(afterTasks)
    expect(errorLogs('Failed to log chat token usage')).toEqual([{ errorName: 'TypeError' }])
    expect(charge).toHaveBeenCalledWith(1200)
    expect(bumpExpiry).toHaveBeenCalledTimes(1)
    expect(errorLogs(SETTLE_FAILED)).toEqual([])
  })

  // #530: the finish reason is read after the turn is marked settled, so a
  // throw there must not escape the settle. Before #530 that throw left the
  // whole turn uncharged, and the charge stays exactly that: nothing for the
  // turn, the cut step's text included. The usage log and the expiry bump
  // still run (neither is a charge); every readable turn is charged as before.
  describe('a step whose finish reason cannot be read (#530)', () => {
    const REASON_UNREAD = "Failed to read a cancelled step's finish reason — turn not charged"
    const unreadableReason = (): CompletedStep =>
      ({
        usage: STEP_USAGE,
        get finishReason(): never {
          throw new TypeError('finish reason unreadable: secret detail')
        },
      }) as unknown as CompletedStep

    it('a turn with an unreadable step is charged nothing, as before #530', async () => {
      const { turn, charge, bumpExpiry, storeEmptyReply } = cancelledTurn({ cutStepChars: 8 })
      expect(() =>
        settleCancelledTurn([step(), unreadableReason(), step('content-filter')], turn),
      ).not.toThrow()
      await Promise.all(afterTasks)
      expect(charge).not.toHaveBeenCalled()
      expect(storeEmptyReply).not.toHaveBeenCalled()
      expect(errorLogs(REASON_UNREAD)).toEqual([{ errorName: 'TypeError' }])
      expect(errorLogs(STEP_UNWEIGHED)).toEqual([])
      expect(bumpExpiry).toHaveBeenCalledTimes(1)
      expect(usageLog()).toMatchObject({
        weighted: 0,
        completedStepUsage: [STEP_USAGE, STEP_USAGE, STEP_USAGE],
      })
      expect(errorLogs(SETTLE_FAILED)).toEqual([])
    })

    it('the same turn with every reason readable is charged as before', async () => {
      const { turn, charge } = cancelledTurn({ cutStepChars: 8 })
      // 1200 for each paid step + 2 for the cut step's 8 chars.
      settleCancelledTurn([step(), step(), step('content-filter')], turn)
      await Promise.all(afterTasks)
      expect(charge).toHaveBeenCalledWith(2402)
      expect(errorLogs(REASON_UNREAD)).toEqual([])
    })

    it('a turn with an unreadable step settles once: a later settle charges nothing', async () => {
      const { turn, charge, bumpExpiry, settle } = cancelledTurn({ cutStepChars: 8 })
      settleCancelledTurn([unreadableReason()], turn)
      settleCancelledTurn([step()], turn)
      await Promise.all(afterTasks)
      expect(settle).toHaveBeenCalledTimes(2)
      expect(settle.mock.results.map(({ value }) => value)).toEqual([true, false])
      expect(charge).not.toHaveBeenCalled()
      expect(bumpExpiry).toHaveBeenCalledTimes(1)
      expect(after).toHaveBeenCalledTimes(1)
    })
  })

  it('an after() that throws is logged by name, and the charge and bump still run', async () => {
    vi.mocked(after).mockImplementationOnce(() => {
      throw new RangeError('after outside a request scope: secret detail')
    })
    const { turn, charge, bumpExpiry } = cancelledTurn()
    expect(() => settleCancelledTurn([step()], turn)).not.toThrow()
    await vi.waitFor(() => expect(bumpExpiry).toHaveBeenCalledTimes(1))
    expect(errorLogs(AFTER_FAILED)).toEqual([{ errorName: 'RangeError' }])
    expect(charge).toHaveBeenCalledWith(1200)
    expect(errorLogs(SETTLE_FAILED)).toEqual([])
  })

  // The backstop: the route's own charge and bump never reject (#460, #523),
  // so only an injected one reaches it. When after() did not take the work,
  // nothing else holds the promise, so its rejection is handled and logged.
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
      const { turn, charge } = cancelledTurn({ bumpExpiry })
      settleCancelledTurn([step()], turn)
      await vi.waitFor(() => expect(errorLogs(SETTLE_FAILED)).toEqual([{ errorName: 'EvalError' }]))
      expect(charge).toHaveBeenCalledTimes(1)
      expect(charge).toHaveBeenCalledWith(1200)
      expect(errorLogs(AFTER_FAILED)).toEqual([{ errorName: 'RangeError' }])
      await nextMacrotask()
      expect(unhandled).not.toHaveBeenCalled()
    })

    it('a charge that rejects is caught there too', async () => {
      afterThrows()
      const charge = vi.fn(() => Promise.reject(new SyntaxError('charge down')))
      const { turn } = cancelledTurn({ charge })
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
  const ROUTE = path.join(SRC, 'app', 'api', 'chat', 'route.ts')

  it('opens with no directive', () => {
    const [first] = parse(MODULE, readFileSync(MODULE, 'utf8')).statements
    expect(first?.getText()).not.toMatch(/^['"]use (?:server|client)['"]/)
  })

  it('is imported by the chat route only', () => {
    const importers = allFiles.filter((file) =>
      descendants(parse(file, readFileSync(file, 'utf8'))).some((node) => {
        const specifier = staticSpecifier(node) ?? dynamicSpecifier(node)
        return specifier !== null && resolveSpecifier(file, specifier).includes(MODULE)
      }),
    )
    expect(importers).toEqual([ROUTE])
  })
})
