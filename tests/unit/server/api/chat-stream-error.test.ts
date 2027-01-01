// #335: the chat route against the REAL AI SDK streamText, driven by an
// offline mock model. Proves how ai v7 ends a turn whose provider stream
// errors after some text (onEnd runs, finishReason 'error', the partial text
// in responseMessages) and that such a turn is neither stored nor charged,
// and that no provider error text reaches the browser.
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextRequest, after } from 'next/server'
import type { MockLanguageModelV4 } from 'ai/test'

// The provider stream part type, read off the mock model (no direct
// @ai-sdk/provider dependency).
type StreamResult = Awaited<ReturnType<MockLanguageModelV4['doStream']>>
type LanguageModelV4StreamPart = StreamResult['stream'] extends ReadableStream<infer P> ? P : never

const { mockInsertValues, mockInsert, mockSelect, mockConvWhere, model, ABORT } = vi.hoisted(() => {
  const mockInsertValues = vi.fn().mockResolvedValue([])
  // #878: the user turn stores insert-first (onConflictDoNothing + returning);
  // the reply rows are awaited directly. Both settle through mockInsertValues.
  const values = (row: unknown): Promise<unknown> & { onConflictDoNothing: () => unknown } => {
    const settled: Promise<unknown> = Promise.resolve(mockInsertValues(row))
    return Object.assign(settled, {
      onConflictDoNothing: () => ({
        returning: async () => {
          await settled
          return [{ id: 'stored-row' }]
        },
      }),
    })
  }
  const mockInsert = vi.fn().mockReturnValue({ values })
  // The history read returns the user turn the route just stored.
  const mockOrderBy = vi.fn().mockResolvedValue([{ role: 'user', content: 'hi' }])
  const mockSelectWhere = vi.fn().mockReturnValue({ orderBy: mockOrderBy })
  const mockFrom = vi.fn().mockReturnValue({ where: mockSelectWhere })
  const mockConvWhere = vi.fn().mockResolvedValue([{ model: 'sonnet' }])
  const mockConvFrom = vi.fn().mockReturnValue({ where: mockConvWhere })
  const mockSelect = vi.fn((projection?: unknown) =>
    projection ? { from: mockConvFrom } : { from: mockFrom },
  )
  // One entry per provider call (step): the parts it streams, or an error it
  // throws, which stands for a call that fails before any output (held open
  // until `hold` resolves, when given, so a test can act mid-turn). An ABORT
  // entry in parts is the turn's deadline passing there (#48): the route's
  // own timeout signal aborts and the provider stream stays open, as a live
  // one would. `client` is the request's own signal (the browser leaving).
  // `maxOutputTokens` records the cap each provider call was sent.
  const ABORT = 'ABORT'
  const model: {
    plan: Array<{ parts?: unknown[]; throws?: Error; hold?: Promise<void> }>
    calls: number
    client: AbortController
    deadline: AbortController
    maxOutputTokens: Array<number | undefined>
  } = {
    plan: [],
    calls: 0,
    client: new AbortController(),
    deadline: new AbortController(),
    maxOutputTokens: [],
  }
  return { mockInsertValues, mockInsert, mockSelect, mockConvWhere, model, ABORT }
})

// A LEAVE entry in a step's parts holds the provider stream open after the
// parts before it until the client leaves (the request's signal aborts);
// then the provider streams the parts after it, as a live model would (#48).
const { LEAVE } = vi.hoisted(() => ({ LEAVE: 'LEAVE' }))

// A DROP entry last in a step's parts is the connection to the model lost
// there: the provider stream itself throws, with no error part, as undici's
// body does when its socket closes, or with `dropError.current` when it is set.
const { DROP, dropError } = vi.hoisted(() => ({
  DROP: 'DROP',
  dropError: { current: undefined as unknown },
}))
const DROP_ERROR_TEXT = 'terminated: other side closed 10.0.0.7'

// An in-memory stand-in for the per-user turn lock (#48 review): one holder at
// a time, and a release frees it only while that holder still holds it, as the
// Redis compare-and-delete does. Each release is recorded, by the turn that
// took the lock, so a test can tell which turn released and when.
const { turnLock, releaseTurn } = vi.hoisted(() => {
  const turnLock: { holder: number | null; conversation: string | null; taken: number } = {
    holder: null,
    conversation: null,
    taken: 0,
  }
  const releaseTurn = vi.fn((turn: number) => {
    if (turnLock.holder === turn) turnLock.holder = null
  })
  return { turnLock, releaseTurn }
})
vi.mock('@/server/chat-turn-lock', () => ({
  acquireChatTurnLock: vi.fn(async (_userId: string, conversationId: string) => {
    if (turnLock.holder !== null) return { status: 'busy' }
    const turn = ++turnLock.taken
    turnLock.holder = turn
    turnLock.conversation = conversationId
    return {
      status: 'held',
      release: async () => {
        releaseTurn(turn)
      },
    }
  }),
  getChatTurnInFlight: vi.fn(async () => (turnLock.holder === null ? null : turnLock.conversation)),
}))

// Work the route hands to next/server's after(), held so a test can await it.
const { afterTasks } = vi.hoisted(() => ({ afterTasks: [] as unknown[] }))

// after() needs a live request scope; the stub only collects what it is given.
vi.mock('next/server', async () => {
  const actual = await vi.importActual<typeof import('next/server')>('next/server')
  return { ...actual, after: vi.fn((task: unknown) => afterTasks.push(task)) }
})

vi.mock('@/auth', () => ({ auth: vi.fn() }))
vi.mock('@/db', () => ({
  db: {
    query: { users: { findFirst: vi.fn().mockResolvedValue({ timezone: 'UTC' }) } },
    insert: mockInsert,
    select: mockSelect,
  },
}))
// The Retry guard is tools-retry.test.ts's concern; its reads need the whole schema.
vi.mock('@/server/chat-retry-guard', () => ({}))
vi.mock('@/server/chat-series-changes', () => ({ listWeekSeries: async () => [] }))
vi.mock('@/server/series-stamp', () => ({ SERIES_STAMP: 'series stamp' }))
vi.mock('@/db/schema', () => ({
  eventSeries: {},
  users: {},
  messages: {},
  conversations: { model: {} },
  events: {},
}))
vi.mock('@/lib/ai', () => ({ tierModels: { sonnet: 'unused', opus: 'unused' } }))
vi.mock('@/lib/chat/model-tiers', async () => {
  const { MockLanguageModelV4, convertArrayToReadableStream } = await import('ai/test')
  const mockModel = new MockLanguageModelV4({
    doStream: async (options) => {
      model.maxOutputTokens.push(options.maxOutputTokens)
      const step = model.plan[Math.min(model.calls++, model.plan.length - 1)]!
      if (step.throws) {
        await step.hold
        throw step.throws
      }
      const parts = step.parts as LanguageModelV4StreamPart[]
      const leave = parts.indexOf(LEAVE as never)
      if (leave !== -1) {
        const client = model.client.signal
        return {
          stream: new ReadableStream<LanguageModelV4StreamPart>({
            start(controller) {
              parts.slice(0, leave).forEach((part) => controller.enqueue(part))
              // A macrotask after the client left, the rest of the reply.
              const finish = (): void => {
                setTimeout(() => {
                  try {
                    parts.slice(leave + 1).forEach((part) => controller.enqueue(part))
                    controller.close()
                  } catch {
                    // The SDK already cancelled this provider stream.
                  }
                }, 10)
              }
              if (client.aborted) finish()
              else client.addEventListener('abort', finish, { once: true })
            },
          }),
        }
      }
      const drop = parts.indexOf(DROP as never)
      if (drop !== -1) {
        // One part per read: an errored stream drops what it still has queued.
        const sent = parts.slice(0, drop)
        return {
          stream: new ReadableStream<LanguageModelV4StreamPart>({
            pull(controller) {
              const next = sent.shift()
              if (next) controller.enqueue(next)
              else controller.error(dropError.current ?? new TypeError(DROP_ERROR_TEXT))
            },
          }),
        }
      }
      const cut = parts.indexOf(ABORT as never)
      if (cut === -1) return { stream: convertArrayToReadableStream(parts) }
      return {
        stream: new ReadableStream<LanguageModelV4StreamPart>({
          start(controller) {
            parts.slice(0, cut).forEach((part) => controller.enqueue(part))
            // A macrotask later, so the parts above have drained through the SDK.
            setTimeout(() => model.deadline.abort(), 10)
          },
        }),
      }
    },
  })
  return {
    MODEL_TIERS: {
      sonnet: { tier: 'sonnet', model: mockModel, multiplier: 1, label: 'Sonnet' },
      opus: { tier: 'opus', model: mockModel, multiplier: 2, label: 'Opus' },
    },
  }
})
// The real streamText, wrapped only so a test can read the options the route
// passed and fire a callback the SDK would not fire a second time.
vi.mock('ai', async (importOriginal) => {
  const actual = await importOriginal<typeof import('ai')>()
  return { ...actual, streamText: vi.fn(actual.streamText) }
})
vi.mock('@/server/queries/conversation-expiry', () => ({
  bumpConversationExpiryForUser: vi.fn().mockResolvedValue(undefined),
}))
vi.mock('@/lib/redis', () => ({
  ratelimit: { limit: vi.fn().mockResolvedValue({ success: true }) },
}))
// The charges storeChargedReply wrote: one per call whose write landed.
const charges = vi.hoisted(() => vi.fn())
// storeChargedReply writes the reply row and its charge as one batch (#871):
// this fake records the row through mockInsertValues, then the charge, so a
// failure injected there rejects the whole write, row and charge together.
vi.mock('@/server/queries/tokens', () => ({
  getTokenBalance: vi.fn().mockResolvedValue(100),
  storeChargedReply: vi.fn(async (userId: string, total: number, reply: ChargedReply) => {
    await mockInsertValues({
      conversationId: reply.conversationId,
      role: 'assistant',
      content: reply.content,
    })
    charges(userId, total)
  }),
}))
vi.mock('@/lib/chat/context-builder', () => ({
  buildContextBlock: vi.fn().mockResolvedValue('test-context-block'),
}))
vi.mock('@/server/viewer-zone', () => ({
  getViewerTimeZone: vi.fn().mockResolvedValue('UTC'),
}))
vi.mock('@/lib/chat/gear-summary', () => ({ getGearSummary: vi.fn().mockResolvedValue(null) }))
vi.mock('@/lib/chat/system-prompt', () => ({
  buildSystemPrompt: vi.fn(() => 'test-system-prompt'),
}))
vi.mock('@/server/queries/cy-goals', () => ({ getCyGoals: vi.fn(), getCyMeasure: vi.fn() }))
vi.mock('@/lib/logger', () => ({ logger: { error: vi.fn(), info: vi.fn() } }))
vi.mock('drizzle-orm', () => ({
  getTableColumns: (table: object) => table,
  eq: vi.fn(),
  ne: vi.fn(),
  desc: vi.fn(),
  asc: vi.fn(),
  gte: vi.fn(),
  and: vi.fn(),
  isNull: vi.fn(),
  notInArray: vi.fn(),
  sql: vi.fn(),
}))

import { APICallError, RetryError, StreamProviderError, streamText } from 'ai'
import { DrizzleQueryError } from 'drizzle-orm/errors'
import { auth } from '@/auth'
import type { ChargedReply } from '@/server/queries/tokens'
import { bumpConversationExpiryForUser } from '@/server/queries/conversation-expiry'
import { logger } from '@/lib/logger'
import { POST } from '@/app/api/chat/route'
import { CHAT_STREAM_ERROR_MESSAGE, CHAT_TOO_LARGE_MESSAGE } from '@/lib/chat/stream-error'
import { CHAT_TURN_DEADLINE_MS } from '@/lib/chat/reply-pending'
import { ERROR_PART_WAIT_MS } from '@/server/chat-settle'

// The SDK turns the route's `timeout` into AbortSignal.timeout(ms); the turn's
// deadline is handed model.deadline's signal instead, which ABORT fires. The
// route passes what is left of the deadline after its setup (#883), a few ms
// short of the whole in a test run, so any value in that last stretch counts.
const SETUP_SLACK_MS = 60_000
const realTimeout = AbortSignal.timeout.bind(AbortSignal)
vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) =>
  ms > CHAT_TURN_DEADLINE_MS - SETUP_SLACK_MS && ms <= CHAT_TURN_DEADLINE_MS
    ? model.deadline.signal
    : realTimeout(ms),
)

const CONVO_ID = '123e4567-e89b-12d3-a456-426614174000'
const PROVIDER_ERROR_TEXT = 'overloaded_error: upstream node 7 detail'
const USAGE = {
  inputTokens: { total: 1000, noCache: 1000, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 200, text: 200, reasoning: 0 },
}

async function startTurn(): Promise<Response> {
  vi.mocked(auth).mockResolvedValue({ user: { id: 'u1' } } as never)
  model.client = new AbortController()
  model.deadline = new AbortController()
  return POST(
    new NextRequest('http://localhost/api/chat', {
      method: 'POST',
      signal: model.client.signal,
      body: JSON.stringify({
        messages: [{ role: 'user', content: 'hi' }],
        conversationId: CONVO_ID,
      }),
      headers: { 'content-type': 'application/json' },
    }),
  )
}

async function runTurn(): Promise<string> {
  const res = await startTurn()
  // Draining the body drives the stream to its end, onEnd included; then the
  // work handed to after() runs to its end too.
  const body = await res.text()
  await Promise.all(afterTasks)
  return body
}

// A turn whose first call is held open, then fails before any output, so
// neither onEnd nor onAbort settles it on its own: a test fires the route's
// onAbort while it is held, as the SDK would mid-turn, then ends it.
async function startUnsettledTurn(): Promise<{
  readonly onAbort: NonNullable<Parameters<typeof streamText>[0]['onAbort']>
  readonly end: () => Promise<void>
}> {
  let release!: () => void
  const hold = new Promise<void>((resolve) => {
    release = resolve
  })
  model.plan = [{ throws: new Error(PROVIDER_ERROR_TEXT), hold }]
  const res = await startTurn()
  return {
    onAbort: vi.mocked(streamText).mock.calls[0]![0].onAbort!,
    end: async () => {
      release()
      await res.text()
      await Promise.all(afterTasks)
    },
  }
}

// #894 ruling: the one row a turn its deadline cut short stores, uncharged:
// its cut-off marker, never a reply.
const CUT_OFF_INSERT = [{ conversationId: CONVO_ID, role: 'cut_off', content: '' }]

function cutOffInserts(): unknown[] {
  return mockInsertValues.mock.calls.filter(([row]) => (row as { role: string }).role === 'cut_off')
}

function assistantInserts(): unknown[] {
  return mockInsertValues.mock.calls.filter(
    ([row]) => (row as { role: string }).role === 'assistant',
  )
}

describe('POST /api/chat with the real AI SDK stream (#335)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    model.calls = 0
    model.maxOutputTokens = []
    dropError.current = undefined
    afterTasks.length = 0
    turnLock.holder = null
    turnLock.taken = 0
  })

  describe('a provider error after some text', () => {
    beforeEach(() => {
      model.plan = [
        {
          parts: [
            { type: 'stream-start', warnings: [] },
            { type: 'text-start', id: 't1' },
            { type: 'text-delta', id: 't1', delta: 'Sure, here is the fir' },
            // What @ai-sdk/anthropic enqueues for an SSE `error` event: an
            // error part and no finish part.
            { type: 'error', error: new Error(PROVIDER_ERROR_TEXT) },
          ],
        },
      ]
    })

    it('stores no assistant row, not even the partial text', async () => {
      await runTurn()
      expect(assistantInserts()).toEqual([])
    })

    it('deducts no tokens', async () => {
      await runTurn()
      expect(charges).not.toHaveBeenCalled()
    })

    it('still logs its usage, flagged failed, and bumps the expiry as usual', async () => {
      await runTurn()
      expect(logger.info).toHaveBeenCalledWith(
        expect.objectContaining({ failed: true, refused: false }),
        'chat token usage',
      )
      expect(bumpConversationExpiryForUser).toHaveBeenCalledWith('u1', CONVO_ID, expect.any(String))
    })

    it('sends the browser a plain error, never the provider text', async () => {
      const body = await runTurn()
      expect(body).toContain('"type":"error"')
      expect(body).toContain(JSON.stringify(CHAT_STREAM_ERROR_MESSAGE))
      expect(body).not.toContain(PROVIDER_ERROR_TEXT)
      expect(logger.error).toHaveBeenCalledWith(expect.anything(), 'chat stream error')
    })

    // #524: both stream onError handlers log by error name only, through the
    // guard, so a logger that throws there cannot cut the turn short before
    // onEnd, which bumps the expiry.
    describe('when the stream error logs throw (#524)', () => {
      const STREAM_ERROR_LOGS = ['streamText error', 'chat stream error']
      const errorLogs = (message: string): unknown[] =>
        vi
          .mocked(logger.error)
          .mock.calls.filter(([, msg]) => msg === message)
          .map(([fields]) => fields)

      it('logs each by error name only, never the provider text', async () => {
        await runTurn()
        // How often the SDK reports the error is its own business; each
        // report is the name alone.
        for (const message of STREAM_ERROR_LOGS) {
          const logs = errorLogs(message)
          expect(logs.length).toBeGreaterThan(0)
          expect(logs).toEqual(logs.map(() => ({ errorName: 'Error' })))
        }
        expect(JSON.stringify(vi.mocked(logger.error).mock.calls)).not.toContain(
          PROVIDER_ERROR_TEXT,
        )
      })

      // #531: an APICallError adds only its numeric status and retry flag, so
      // overload, rate-limit and auth failures can be told apart.
      const PROVIDER_BODY = 'upstream node 7: secret response body'
      const PROVIDER_HEADER = 'upstream header secret'
      const PROVIDER_DATA = 'upstream data secret'
      const PROVIDER_CAUSE = 'upstream cause secret'
      const failWith = (error: unknown): void => {
        model.plan = [
          {
            parts: [
              { type: 'stream-start', warnings: [] },
              { type: 'text-start', id: 't1' },
              { type: 'text-delta', id: 't1', delta: 'Sure' },
              { type: 'error', error },
            ],
          },
        ]
      }

      it('an APICallError logs its status and retry flag, and no provider text', async () => {
        failWith(
          new APICallError({
            message: PROVIDER_ERROR_TEXT,
            url: 'https://api.example.test/v1/messages',
            requestBodyValues: { secret: 'user text' },
            statusCode: 529,
            responseBody: PROVIDER_BODY,
            isRetryable: true,
            responseHeaders: { 'x-upstream': PROVIDER_HEADER },
            data: { detail: PROVIDER_DATA },
            cause: new Error(PROVIDER_CAUSE),
          }),
        )
        await runTurn()
        // The SDK may also report a generic wrapper error after the provider's
        // own; that one is the name alone. The provider's error carries the two.
        for (const message of STREAM_ERROR_LOGS) {
          const logs = errorLogs(message)
          expect(logs).toContainEqual({
            errorName: 'AI_APICallError',
            statusCode: 529,
            isRetryable: true,
          })
        }
        const logged = JSON.stringify(vi.mocked(logger.error).mock.calls)
        for (const text of [
          PROVIDER_ERROR_TEXT,
          PROVIDER_BODY,
          PROVIDER_HEADER,
          PROVIDER_DATA,
          PROVIDER_CAUSE,
          'user text',
          'api.example.test',
        ]) {
          expect(logged).not.toContain(text)
        }
      })

      it('a non-APICallError with the same fields logs the name only', async () => {
        failWith(
          Object.assign(new Error(PROVIDER_ERROR_TEXT), { statusCode: 529, isRetryable: true }),
        )
        await runTurn()
        const logs = errorLogs('chat stream error')
        expect(logs.length).toBeGreaterThan(0)
        expect(logs).toEqual(logs.map(() => ({ errorName: 'Error' })))
      })

      it('a drizzle-wrapped driver error logs the driver error name (#665)', async () => {
        failWith(new DrizzleQueryError('select 1', [], new RangeError('driver failure')))
        await runTurn()
        const logs = errorLogs('chat stream error')
        // The SDK reports the error more than once, the later reports as a
        // plain wrapper: the route's report of the thrown error names the driver's.
        expect(logs).toContainEqual({ errorName: 'RangeError' })
      })

      it('fields of the wrong type are left out', async () => {
        failWith(
          new APICallError({
            message: 'm',
            url: 'u',
            requestBodyValues: {},
            statusCode: '529' as never,
            isRetryable: 'yes' as never,
          }),
        )
        await runTurn()
        const logs = errorLogs('chat stream error')
        expect(logs).toContainEqual({ errorName: 'AI_APICallError' })
        expect(JSON.stringify(logs)).not.toMatch(/statusCode|isRetryable/)
      })

      it('a getter that throws is contained: the turn still ends and bumps the expiry', async () => {
        const error = new APICallError({ message: 'm', url: 'u', requestBodyValues: {} })
        Object.defineProperty(error, 'statusCode', {
          get(): never {
            throw new TypeError('getter secret detail')
          },
        })
        failWith(error)
        const body = await runTurn()
        expect(bumpConversationExpiryForUser).toHaveBeenCalledWith(
          'u1',
          CONVO_ID,
          expect.any(String),
        )
        expect(body).toContain(JSON.stringify(CHAT_STREAM_ERROR_MESSAGE))
        expect(JSON.stringify(vi.mocked(logger.error).mock.calls)).not.toContain('secret')
        // The inner guard keeps the name: the provider's own error is still logged.
        for (const message of STREAM_ERROR_LOGS) {
          expect(errorLogs(message)).toContainEqual({ errorName: 'AI_APICallError' })
        }
      })

      // #540: what ai@7 surfaces after its retries (an AI_RetryError) and for a
      // provider error mid-stream (an AI_StreamProviderError).
      const HOSTILE_TEXTS = [
        PROVIDER_ERROR_TEXT,
        PROVIDER_BODY,
        PROVIDER_HEADER,
        PROVIDER_DATA,
        PROVIDER_CAUSE,
        'user text',
        'api.example.test',
      ]
      const expectNoProviderText = (): void => {
        const logged = JSON.stringify(vi.mocked(logger.error).mock.calls)
        for (const text of HOSTILE_TEXTS) expect(logged).not.toContain(text)
      }
      // The provider's own error is logged, and every log (the SDK's generic
      // wrapper included) is a name alone.
      const expectNameOnly = (errorName: string): void => {
        const logs = errorLogs('chat stream error')
        expect(logs).toContainEqual({ errorName })
        for (const log of logs) expect(Object.keys(log as object)).toEqual(['errorName'])
      }
      const hostileCallError = (statusCode: unknown, isRetryable: unknown): APICallError =>
        new APICallError({
          message: PROVIDER_ERROR_TEXT,
          url: 'https://api.example.test/v1/messages',
          requestBodyValues: { secret: 'user text' },
          statusCode: statusCode as number,
          responseBody: PROVIDER_BODY,
          isRetryable: isRetryable as boolean,
          responseHeaders: { 'x-upstream': PROVIDER_HEADER },
          data: { detail: PROVIDER_DATA },
          cause: new Error(PROVIDER_CAUSE),
        })
      // As the SDK's retry builds it: the message quotes the last error's text.
      const retryError = (errors: unknown[]): RetryError =>
        new RetryError({
          message: `Failed after ${errors.length} attempts. Last error: ${PROVIDER_ERROR_TEXT}`,
          reason: 'maxRetriesExceeded',
          errors,
        })

      describe('an AI_RetryError (#540)', () => {
        it("adds its last APICallError's status and retry flag, and nothing else", async () => {
          failWith(retryError([hostileCallError(429, true), hostileCallError(529, true)]))
          await runTurn()
          for (const message of STREAM_ERROR_LOGS) {
            const logs = errorLogs(message)
            expect(logs).toContainEqual({
              errorName: 'AI_RetryError',
              statusCode: 529,
              isRetryable: true,
            })
            // The earlier attempt's status, the reason and the count stay out.
            expect(JSON.stringify(logs)).not.toMatch(/429|maxRetriesExceeded|reason|errors/)
          }
          expectNoProviderText()
        })

        it('a first call that fails after its retries logs the same fields', async () => {
          model.plan = [{ throws: retryError([hostileCallError(503, true)]) }]
          await runTurn()
          for (const message of STREAM_ERROR_LOGS) {
            expect(errorLogs(message)).toContainEqual({
              errorName: 'AI_RetryError',
              statusCode: 503,
              isRetryable: true,
            })
          }
          expectNoProviderText()
        })

        it('a last error that is not an APICallError logs the name only', async () => {
          const lookalike = Object.assign(new Error(PROVIDER_ERROR_TEXT), {
            statusCode: 529,
            isRetryable: true,
          })
          failWith(retryError([lookalike]))
          await runTurn()
          expectNameOnly('AI_RetryError')
          expectNoProviderText()
        })

        it("a last APICallError's fields of the wrong type are left out", async () => {
          failWith(retryError([hostileCallError('529', 'yes')]))
          await runTurn()
          expectNameOnly('AI_RetryError')
        })

        it('a lastError getter that throws is contained: the name alone, the turn ends', async () => {
          const error = retryError([hostileCallError(529, true)])
          Object.defineProperty(error, 'lastError', {
            get(): never {
              throw new TypeError('getter secret detail')
            },
          })
          failWith(error)
          const body = await runTurn()
          expect(bumpConversationExpiryForUser).toHaveBeenCalledWith(
            'u1',
            CONVO_ID,
            expect.any(String),
          )
          expect(body).toContain(JSON.stringify(CHAT_STREAM_ERROR_MESSAGE))
          expect(JSON.stringify(vi.mocked(logger.error).mock.calls)).not.toContain('secret')
          for (const message of STREAM_ERROR_LOGS) {
            expect(errorLogs(message)).toContainEqual({ errorName: 'AI_RetryError' })
          }
        })

        it('another error carrying a lastError logs the name only', async () => {
          failWith(
            Object.assign(new Error(PROVIDER_ERROR_TEXT), {
              lastError: hostileCallError(529, true),
            }),
          )
          await runTurn()
          expectNameOnly('Error')
          expectNoProviderText()
        })
      })

      describe('an AI_StreamProviderError (#540)', () => {
        const streamProviderError = (type: unknown): StreamProviderError =>
          new StreamProviderError({
            message: PROVIDER_ERROR_TEXT,
            type: type as string,
            code: PROVIDER_DATA,
            statusCode: 529,
            isRetryable: true,
            data: { detail: PROVIDER_DATA, header: PROVIDER_HEADER, body: PROVIDER_BODY },
            cause: new Error(PROVIDER_CAUSE),
          })

        it('adds only its known error type: no status, flag, code, data or text', async () => {
          failWith(streamProviderError('overloaded_error'))
          await runTurn()
          for (const message of STREAM_ERROR_LOGS) {
            const logs = errorLogs(message)
            expect(logs).toContainEqual({
              errorName: 'AI_StreamProviderError',
              errorType: 'overloaded_error',
            })
            expect(JSON.stringify(logs)).not.toMatch(/statusCode|isRetryable|529/)
          }
          expectNoProviderText()
        })

        it.each([
          'api_error',
          'overloaded_error',
          'rate_limit_error',
          'request_too_large',
          'authentication_error',
          'permission_error',
          'not_found_error',
          'billing_error',
          'invalid_request_error',
          'timeout_error',
        ])('logs the known error type %s', async (type) => {
          failWith(streamProviderError(type))
          await runTurn()
          for (const message of STREAM_ERROR_LOGS) {
            expect(errorLogs(message)).toContainEqual({
              errorName: 'AI_StreamProviderError',
              errorType: type,
            })
          }
          expectNoProviderText()
        })

        it("a provider's raw SSE error payload, normalized by the SDK, logs its type", async () => {
          failWith({
            type: 'rate_limit_error',
            message: PROVIDER_ERROR_TEXT,
            detail: PROVIDER_DATA,
          })
          await runTurn()
          for (const message of STREAM_ERROR_LOGS) {
            expect(errorLogs(message)).toContainEqual({
              errorName: 'AI_StreamProviderError',
              errorType: 'rate_limit_error',
            })
          }
          expectNoProviderText()
        })

        it.each([
          ['free text', `overloaded_error: ${PROVIDER_ERROR_TEXT}`],
          ['an unknown type', 'upstream_secret_error'],
          ['a number', 529],
          ['no type', undefined],
        ])('a type that is %s is left out', async (_case, type) => {
          failWith(streamProviderError(type))
          await runTurn()
          expectNameOnly('AI_StreamProviderError')
          expectNoProviderText()
          expect(JSON.stringify(vi.mocked(logger.error).mock.calls)).not.toContain('upstream')
        })

        it('another error carrying a known type logs the name only', async () => {
          failWith(Object.assign(new Error(PROVIDER_ERROR_TEXT), { type: 'overloaded_error' }))
          await runTurn()
          expectNameOnly('Error')
        })

        it('a type getter that throws is contained: the name alone, the turn ends', async () => {
          const error = streamProviderError('overloaded_error')
          Object.defineProperty(error, 'type', {
            get(): never {
              throw new TypeError('getter secret detail')
            },
          })
          failWith(error)
          const body = await runTurn()
          expect(bumpConversationExpiryForUser).toHaveBeenCalledWith(
            'u1',
            CONVO_ID,
            expect.any(String),
          )
          expect(body).toContain(JSON.stringify(CHAT_STREAM_ERROR_MESSAGE))
          expect(JSON.stringify(vi.mocked(logger.error).mock.calls)).not.toContain('secret')
          for (const message of STREAM_ERROR_LOGS) {
            expect(errorLogs(message)).toContainEqual({ errorName: 'AI_StreamProviderError' })
          }
        })
      })

      it('still bumps the expiry, charges nothing and sends the fixed error', async () => {
        vi.mocked(logger.error).mockImplementation((_fields: unknown, msg?: unknown) => {
          if (STREAM_ERROR_LOGS.includes(msg as string)) {
            throw new EvalError('log transport down: secret detail')
          }
        })
        let body: string
        try {
          body = await runTurn()
        } finally {
          vi.mocked(logger.error).mockReset()
        }
        expect(bumpConversationExpiryForUser).toHaveBeenCalledTimes(1)
        expect(bumpConversationExpiryForUser).toHaveBeenCalledWith(
          'u1',
          CONVO_ID,
          expect.any(String),
        )
        expect(charges).not.toHaveBeenCalled()
        expect(assistantInserts()).toEqual([])
        expect(logger.info).toHaveBeenCalledWith(
          expect.objectContaining({ failed: true, refused: false }),
          'chat token usage',
        )
        expect(body).toContain(JSON.stringify(CHAT_STREAM_ERROR_MESSAGE))
        expect(body).not.toContain(PROVIDER_ERROR_TEXT)
      })
    })
  })

  it('a first provider call that fails before any output never reaches onEnd: nothing stored or charged', async () => {
    model.plan = [{ throws: new Error(PROVIDER_ERROR_TEXT) }]
    const body = await runTurn()
    expect(assistantInserts()).toEqual([])
    expect(charges).not.toHaveBeenCalled()
    expect(logger.info).not.toHaveBeenCalledWith(expect.anything(), 'chat token usage')
    expect(body).not.toContain(PROVIDER_ERROR_TEXT)
  })

  // #48 review: such a turn settles through neither onEnd nor onAbort, but its
  // end must still bump updatedAt, or a reload reads it as a reply in flight
  // and blocks sending until the pending window runs out.
  it('a first provider call that fails before any output still bumps the expiry once, uncharged', async () => {
    model.plan = [{ throws: new Error(PROVIDER_ERROR_TEXT) }]
    await runTurn()
    expect(bumpConversationExpiryForUser).toHaveBeenCalledTimes(1)
    expect(bumpConversationExpiryForUser).toHaveBeenCalledWith('u1', CONVO_ID, expect.any(String))
    expect(charges).not.toHaveBeenCalled()
  })

  it('a failed end-of-turn bump is logged by name, and the turn still ends', async () => {
    vi.mocked(bumpConversationExpiryForUser).mockRejectedValueOnce(new Error('db down: secret'))
    model.plan = [{ throws: new Error(PROVIDER_ERROR_TEXT) }]
    await runTurn()
    expect(
      vi
        .mocked(logger.error)
        .mock.calls.filter(([, msg]) => msg === 'Failed to bump conversation expiry')
        .map(([fields]) => fields),
    ).toEqual([{ errorName: 'Error', conversationId: CONVO_ID }])
  })

  // A later step's call failing before output ends the stream with an error
  // part and no finish part, so onEnd runs on step 1 (finish reason
  // 'tool-calls'). The turn still failed: nothing stored or charged.
  it('a later step that fails before any output: nothing stored or charged, logged failed', async () => {
    model.plan = [
      {
        parts: [
          { type: 'stream-start', warnings: [] },
          { type: 'text-start', id: 't0' },
          { type: 'text-delta', id: 't0', delta: 'Let me look. ' },
          { type: 'text-end', id: 't0' },
          {
            type: 'tool-call',
            toolCallId: 'c1',
            toolName: 'showLifeBalance',
            input: JSON.stringify({ categories: [{ label: 'Work', minutes: 60 }] }),
          },
          {
            type: 'finish',
            finishReason: { unified: 'tool-calls', raw: 'tool_use' },
            usage: USAGE,
          },
        ],
      },
      { throws: new Error(PROVIDER_ERROR_TEXT) },
    ]
    const body = await runTurn()
    expect(model.calls).toBeGreaterThanOrEqual(2)
    expect(assistantInserts()).toEqual([])
    expect(charges).not.toHaveBeenCalled()
    expect(logger.info).toHaveBeenCalledWith(
      expect.objectContaining({ failed: true }),
      'chat token usage',
    )
    expect(body).not.toContain(PROVIDER_ERROR_TEXT)
  })

  // #352: a stream cut off server- or provider-side with no error is a turn
  // the user never got, like #335. Anthropic closes such a stream with a
  // synthetic finish 'interrupted'; another provider may send no finish part.
  describe('a stream cut off with no error', () => {
    const textSoFar = [
      { type: 'stream-start', warnings: [] },
      { type: 'text-start', id: 't1' },
      { type: 'text-delta', id: 't1', delta: 'Sure, here is the fir' },
    ]
    const cases = [
      {
        name: "finish 'interrupted'",
        parts: [
          ...textSoFar,
          {
            type: 'finish',
            finishReason: { unified: 'interrupted', raw: undefined },
            usage: USAGE,
          },
        ],
      },
      { name: 'no finish part', parts: textSoFar },
    ]

    it.each(cases)('$name: no store, no charge, usage logged failed', async ({ parts }) => {
      model.plan = [{ parts }]
      await runTurn()
      expect(assistantInserts()).toEqual([])
      expect(charges).not.toHaveBeenCalled()
      expect(logger.info).toHaveBeenCalledWith(
        expect.objectContaining({ failed: true }),
        'chat token usage',
      )
    })

    // useChat only drops the partial reply and shows Retry on an error chunk;
    // a plain finish would leave the cut-off text on screen as the answer.
    it.each(cases)('$name: the browser gets the plain error chunk', async ({ parts }) => {
      model.plan = [{ parts }]
      const body = await runTurn()
      expect(body).toContain(
        JSON.stringify({ type: 'error', errorText: CHAT_STREAM_ERROR_MESSAGE }),
      )
    })
  })

  // The connection to the MODEL lost mid-reply. The SDK rethrows a provider
  // stream that throws, past onError, onEnd and onAbort, so the response body
  // broke too and the browser took it for its own connection dropping, which
  // offers no Retry; and no marker was stored for a reload to show.
  describe('the connection to the model is lost', () => {
    const START = { type: 'stream-start', warnings: [] }
    const textSoFar = [
      START,
      { type: 'text-start', id: 't1' },
      { type: 'text-delta', id: 't1', delta: 'Sure, here is the fir' },
    ]
    const toolCall = {
      type: 'tool-call',
      toolCallId: 'c1',
      toolName: 'showLifeBalance',
      input: JSON.stringify({ categories: [{ label: 'Work', minutes: 60 }] }),
    }
    const finish = (unified: string): object => ({
      type: 'finish',
      finishReason: { unified, raw: undefined },
      usage: USAGE,
    })
    const toolStep = { parts: [START, toolCall, finish('tool-calls')] }
    const CUT_OFF_CHUNK = '{"type":"message-metadata","messageMetadata":{"cutOff":true}}'
    const ERROR_CHUNK = JSON.stringify({ type: 'error', errorText: CHAT_STREAM_ERROR_MESSAGE })

    const cases = [
      { name: 'it throws after some text', plan: [{ parts: [...textSoFar, DROP] }] },
      { name: 'it throws after a tool call', plan: [{ parts: [START, toolCall, DROP] }] },
      { name: 'it throws before any output', plan: [{ parts: [START, DROP] }] },
      { name: 'it throws before any part', plan: [{ parts: [DROP] }] },
      {
        name: 'a later step throws after some text',
        plan: [toolStep, { parts: [...textSoFar, DROP] }],
      },
      { name: 'a later step throws before any output', plan: [toolStep, { parts: [DROP] }] },
      { name: 'it closes after some text', plan: [{ parts: textSoFar }] },
      { name: 'it closes before any output', plan: [{ parts: [START] }] },
      { name: 'a later step closes before any output', plan: [toolStep, { parts: [START] }] },
      {
        name: "it ends with finish 'interrupted'",
        plan: [{ parts: [...textSoFar, finish('interrupted')] }],
      },
    ]

    it.each(cases)(
      '$name: the browser is told Cy was cut off, then the error',
      async ({ plan }) => {
        model.plan = plan
        const body = await runTurn()
        // Ahead of the error: useChat reads nothing after one (#897).
        expect(body.split(CUT_OFF_CHUNK)).toHaveLength(2)
        expect(body.split(ERROR_CHUNK)).toHaveLength(2)
        expect(body.indexOf(CUT_OFF_CHUNK)).toBeLessThan(body.indexOf(ERROR_CHUNK))
        expect(body).not.toContain(DROP_ERROR_TEXT)
        expect(model.calls).toBe(plan.length)
      },
    )

    it.each(cases)(
      '$name: one marker, no reply, no charge, the lock freed once',
      async ({ plan }) => {
        model.plan = plan
        await runTurn()
        expect(assistantInserts()).toEqual([])
        expect(cutOffInserts()).toEqual([CUT_OFF_INSERT])
        expect(charges).not.toHaveBeenCalled()
        expect(bumpConversationExpiryForUser).toHaveBeenCalledTimes(1)
        expect(releaseTurn).toHaveBeenCalledExactlyOnceWith(1)
        // The marker is in before the lock is free, so a Retry finds it.
        expect(releaseTurn.mock.invocationCallOrder[0]).toBeGreaterThan(
          mockInsertValues.mock.invocationCallOrder.at(-1)!,
        )
        expect(turnLock.holder).toBeNull()
      },
    )

    it('its usage is logged as failed, and the loss by names only', async () => {
      model.plan = [toolStep, { parts: [...textSoFar, DROP] }]
      await runTurn()
      expect(logger.info).toHaveBeenCalledWith(
        expect.objectContaining({ failed: true }),
        'chat token usage',
      )
      expect(logger.error).toHaveBeenCalledWith(
        { errorName: 'ProviderStreamCutError', causeName: 'TypeError' },
        'streamText error',
      )
      expect(JSON.stringify(vi.mocked(logger.error).mock.calls)).not.toContain(DROP_ERROR_TEXT)
    })

    it('a socket error the provider wrapped in its own is logged by the socket error', async () => {
      const lost = (cause?: unknown): APICallError =>
        new APICallError({
          message: DROP_ERROR_TEXT,
          url: 'https://provider.test',
          requestBodyValues: {},
          cause,
        })
      dropError.current = lost(new TypeError(DROP_ERROR_TEXT))
      model.plan = [{ parts: [...textSoFar, DROP] }]
      await runTurn()
      expect(logger.error).toHaveBeenCalledWith(
        { errorName: 'ProviderStreamCutError', causeName: 'TypeError' },
        'streamText error',
      )
      model.calls = 0
      dropError.current = lost()
      await runTurn()
      expect(logger.error).toHaveBeenCalledWith(
        { errorName: 'ProviderStreamCutError', causeName: 'AI_APICallError' },
        'streamText error',
      )
      expect(JSON.stringify(vi.mocked(logger.error).mock.calls)).not.toContain(DROP_ERROR_TEXT)
    })

    it('a page that has left too still gets the marker, and the lock is freed once', async () => {
      model.plan = [{ parts: [...textSoFar, DROP] }]
      const res = await startTurn()
      await res.body!.cancel()
      await Promise.all(afterTasks)
      expect(cutOffInserts()).toEqual([CUT_OFF_INSERT])
      expect(charges).not.toHaveBeenCalled()
      expect(releaseTurn).toHaveBeenCalledExactlyOnceWith(1)
    })

    it('lost once the reply had finished: the reply is whole, stored and charged once', async () => {
      model.plan = [{ parts: [...textSoFar, { type: 'text-end', id: 't1' }, finish('stop'), DROP] }]
      const body = await runTurn()
      expect(body).toContain('"type":"finish"')
      expect(body).not.toContain('"type":"error"')
      expect(assistantInserts()).toHaveLength(1)
      expect(cutOffInserts()).toEqual([])
      expect(charges).toHaveBeenCalledTimes(1)
      expect(releaseTurn).toHaveBeenCalledExactlyOnceWith(1)
    })

    // An answer of the provider's, not a lost connection: failed as before.
    it('an error part stays the plain error, with no marker', async () => {
      model.plan = [
        { parts: [...textSoFar, { type: 'error', error: new Error(PROVIDER_ERROR_TEXT) }] },
      ]
      const body = await runTurn()
      expect(body).toContain(ERROR_CHUNK)
      expect(body).not.toContain(CUT_OFF_CHUNK)
      expect(cutOffInserts()).toEqual([])
    })
  })

  // #894 owner ruling, "cap reply length": a step that hits the per-step cap
  // ends with a proper finish part, reason 'length', not a cut-off one. After
  // a drawn card it is an answered turn: stored, charged in full, no error.
  // cybond-specs#60: with no card drawn and nothing written, its words stop
  // mid-reply, so it is failed: no row, no charge, and the error chunk.
  describe("a reply that hit the per-step cap (finish 'length')", () => {
    const toolStep = {
      parts: [
        { type: 'stream-start', warnings: [] },
        {
          type: 'tool-call',
          toolCallId: 'c1',
          toolName: 'showLifeBalance',
          input: JSON.stringify({ categories: [{ label: 'Work', minutes: 60 }] }),
        },
        { type: 'finish', finishReason: { unified: 'tool-calls', raw: 'tool_use' }, usage: USAGE },
      ],
    }
    const cappedStep = {
      parts: [
        { type: 'stream-start', warnings: [] },
        { type: 'text-start', id: 't1' },
        { type: 'text-delta', id: 't1', delta: 'Here is your week: Mon' },
        { type: 'text-end', id: 't1' },
        { type: 'finish', finishReason: { unified: 'length', raw: 'max_tokens' }, usage: USAGE },
      ],
    }

    it('every step is sent the cap, and the capped step ends the turn', async () => {
      model.plan = [toolStep, cappedStep, cappedStep]
      await runTurn()
      expect(model.maxOutputTokens).toEqual([16_000, 16_000])
    })

    it('is stored as a normal reply and charged in full, with no cut-off marker', async () => {
      model.plan = [toolStep, cappedStep]
      await runTurn()
      expect(assistantInserts()).toEqual([
        [{ conversationId: CONVO_ID, role: 'assistant', content: 'Here is your week: Mon' }],
      ])
      expect(cutOffInserts()).toEqual([])
      expect(charges).toHaveBeenCalledTimes(1)
      expect(charges).toHaveBeenCalledWith('u1', 2400)
      expect(logger.info).toHaveBeenCalledWith(
        expect.objectContaining({ failed: false, refused: false }),
        'chat token usage',
      )
    })

    it('after the card, the browser gets the finish, and no error chunk', async () => {
      model.plan = [toolStep, cappedStep]
      const body = await runTurn()
      expect(body).not.toContain('"type":"error"')
      expect(body).toContain('"type":"finish"')
    })

    it('with no card and no write: failed, no row, no charge, and the too-large chunk', async () => {
      model.plan = [cappedStep]
      const body = await runTurn()
      expect(assistantInserts()).toEqual([])
      expect(cutOffInserts()).toEqual([])
      expect(charges).not.toHaveBeenCalled()
      expect(logger.info).toHaveBeenCalledWith(
        expect.objectContaining({ weighted: 1200, failed: true, refused: false }),
        'chat token usage',
      )
      expect(body).toContain(JSON.stringify({ type: 'error', errorText: CHAT_TOO_LARGE_MESSAGE }))
    })
  })

  // A turn that ends with no reply text and no tool call gave the person
  // nothing to see: adaptive thinking can use a step's whole cap before any
  // text (finish 'length', reasoning only), or a step can end with no text.
  // It is a failed turn: nothing stored or charged, its usage logged as our
  // cost, and the browser gets the error chunk that offers Retry.
  describe('a reply with no text and no tool call', () => {
    const START = { type: 'stream-start', warnings: [] }
    const finish = (unified: string, raw: string): unknown => ({
      type: 'finish',
      finishReason: { unified, raw },
      usage: USAGE,
    })
    const thinking = [
      { type: 'reasoning-start', id: 'r1' },
      { type: 'reasoning-delta', id: 'r1', delta: 'Weighing the week against the goals' },
      { type: 'reasoning-end', id: 'r1' },
    ]
    const blankCases = [
      {
        name: "thinking used the whole step cap (finish 'length')",
        parts: [START, ...thinking, finish('length', 'max_tokens')],
        errorText: CHAT_TOO_LARGE_MESSAGE,
      },
      {
        name: "a step that ends with nothing (finish 'stop')",
        parts: [START, finish('stop', 'end_turn')],
        errorText: CHAT_STREAM_ERROR_MESSAGE,
      },
      {
        name: 'a reply of whitespace only',
        parts: [
          START,
          ...thinking,
          { type: 'text-start', id: 't1' },
          { type: 'text-delta', id: 't1', delta: ' \n ' },
          { type: 'text-end', id: 't1' },
          finish('stop', 'end_turn'),
        ],
        errorText: CHAT_STREAM_ERROR_MESSAGE,
      },
    ]

    it.each(blankCases)('$name: no row, no charge, usage logged failed', async ({ parts }) => {
      model.plan = [{ parts }]
      await runTurn()
      expect(assistantInserts()).toEqual([])
      expect(cutOffInserts()).toEqual([])
      expect(charges).not.toHaveBeenCalled()
      expect(logger.info).toHaveBeenCalledWith(
        expect.objectContaining({ weighted: 1200, failed: true, refused: false, blank: true }),
        'chat token usage',
      )
      expect(bumpConversationExpiryForUser).toHaveBeenCalledWith('u1', CONVO_ID, expect.any(String))
    })

    // useChat shows "Cy couldn't respond" with Retry only on an error chunk;
    // a plain finish would leave an empty reply on screen, with no Retry.
    it.each(blankCases)(
      '$name: the browser gets its fixed error chunk',
      async ({ parts, errorText }) => {
        model.plan = [{ parts }]
        const body = await runTurn()
        expect(body).toContain(JSON.stringify({ type: 'error', errorText }))
      },
    )

    // A tool call is something the person was given (a card, a chart) or
    // work done (an event written), so a turn that made one and then said
    // nothing is answered: its empty row is stored and charged (#48), and
    // its Retry is refused rather than run, and written, twice.
    const toolStep = {
      parts: [
        START,
        {
          type: 'tool-call',
          toolCallId: 'c1',
          toolName: 'showLifeBalance',
          input: JSON.stringify({ categories: [{ label: 'Work', minutes: 60 }] }),
        },
        finish('tool-calls', 'tool_use'),
      ],
    }

    it('a tool call, then nothing said: the empty row, charged, and no error chunk', async () => {
      model.plan = [toolStep, { parts: [START, ...thinking, finish('length', 'max_tokens')] }]
      const body = await runTurn()
      expect(assistantInserts()).toEqual([
        [{ conversationId: CONVO_ID, role: 'assistant', content: '' }],
      ])
      expect(charges).toHaveBeenCalledExactlyOnceWith('u1', 2400)
      expect(logger.info).toHaveBeenCalledWith(
        expect.not.objectContaining({ blank: true }),
        'chat token usage',
      )
      expect(body).not.toContain('"type":"error"')
    })

    // #275: a refusal with no text stays a refusal. The browser reads its own
    // finish reason and shows its refused state; no error chunk is added.
    it('a refusal with no text stays refused: uncharged, not failed, no error chunk', async () => {
      model.plan = [{ parts: [START, finish('content-filter', 'refusal')] }]
      const body = await runTurn()
      expect(assistantInserts()).toEqual([])
      expect(charges).not.toHaveBeenCalled()
      expect(logger.info).toHaveBeenCalledWith(
        expect.objectContaining({ failed: false, refused: true }),
        'chat token usage',
      )
      expect(body).not.toContain('"type":"error"')
    })
  })

  it('a turn that finishes normally is still stored and charged', async () => {
    model.plan = [
      {
        parts: [
          { type: 'stream-start', warnings: [] },
          { type: 'text-start', id: 't1' },
          { type: 'text-delta', id: 't1', delta: 'All done.' },
          { type: 'text-end', id: 't1' },
          { type: 'finish', finishReason: { unified: 'stop', raw: 'end_turn' }, usage: USAGE },
        ],
      },
    ]
    await runTurn()
    expect(assistantInserts()).toEqual([
      [{ conversationId: CONVO_ID, role: 'assistant', content: 'All done.' }],
    ])
    expect(charges).toHaveBeenCalledWith('u1', 1200)
    expect(charges).toHaveBeenCalledTimes(1)
    expect(logger.info).toHaveBeenCalledWith(
      expect.not.objectContaining({ estimated: true }),
      'chat token usage',
    )
  })

  describe('a finished turn whose bookkeeping throws', () => {
    beforeEach(() => {
      model.plan = [
        {
          parts: [
            { type: 'stream-start', warnings: [] },
            { type: 'text-start', id: 't1' },
            { type: 'text-delta', id: 't1', delta: 'All done.' },
            { type: 'text-end', id: 't1' },
            { type: 'finish', finishReason: { unified: 'stop', raw: 'end_turn' }, usage: USAGE },
          ],
        },
      ]
    })

    it('an assistant row that fails to store is logged, and the turn is still charged', async () => {
      const storeError = new Error('insert failed')
      mockInsertValues
        .mockResolvedValueOnce([]) // the user turn
        .mockRejectedValueOnce(storeError) // the assistant reply
      await runTurn()
      // #460: by name only; a failed write's error can carry the reply text.
      expect(logger.error).toHaveBeenCalledWith(
        { errorName: 'Error', conversationId: CONVO_ID },
        'Failed to persist assistant message',
      )
      expect(charges).toHaveBeenCalledWith('u1', 1200)
      expect(bumpConversationExpiryForUser).toHaveBeenCalledWith('u1', CONVO_ID, expect.any(String))
    })

    it('an expiry bump that throws is logged after the charge', async () => {
      const bumpError = new Error('bump failed')
      vi.mocked(bumpConversationExpiryForUser).mockRejectedValueOnce(bumpError)
      await runTurn()
      expect(charges).toHaveBeenCalledWith('u1', 1200)
      expect(logger.error).toHaveBeenCalledWith(
        { errorName: 'Error', conversationId: CONVO_ID },
        'Failed to bump conversation expiry',
      )
    })
  })

  // #354, #48: a turn its deadline cuts short (the route's own timeout; a
  // client leaving no longer aborts a turn). #894 ruling: it is never charged.
  // It stores only its cut-off marker row, which a reload shows as "Cy was cut
  // off", and its Retry runs the turn again, charged normally. What it cost is
  // still logged: completed steps at their exact weighted usage, the cut
  // step's text as an output estimate of floor(chars / 4) tokens.
  describe('a turn cut short by its deadline', () => {
    const toolStep = (usage: object): unknown[] => [
      { type: 'stream-start', warnings: [] },
      { type: 'text-start', id: 't0' },
      { type: 'text-delta', id: 't0', delta: 'Let me look. ' },
      { type: 'text-end', id: 't0' },
      {
        type: 'tool-call',
        toolCallId: 'c1',
        toolName: 'showLifeBalance',
        input: JSON.stringify({ categories: [{ label: 'Work', minutes: 60 }] }),
      },
      { type: 'finish', finishReason: { unified: 'tool-calls', raw: 'tool_use' }, usage },
    ]
    const usageLog = (): Record<string, unknown> =>
      vi.mocked(logger.info).mock.calls.find(([, msg]) => msg === 'chat token usage')![0] as Record<
        string,
        unknown
      >
    const errorLogs = (message: string): unknown[] =>
      vi
        .mocked(logger.error)
        .mock.calls.filter(([, msg]) => msg === message)
        .map(([fields]) => fields)
    const MARKER_FAILED = 'Failed to store the cut-off marker'

    const STEP_USAGE = { inputTokenDetails: { noCacheTokens: 1000 }, outputTokens: 200 }
    // A held turn that nothing has settled yet, so onAbort can be fired here
    // with recorded steps. after() must hold the work as soon as onAbort
    // returns, before anything is awaited; then the turn and that work end.
    const abortUnsettledTurn = async (steps: object[]): Promise<unknown> => {
      const turn = await startUnsettledTurn()
      const registered = vi.mocked(after).mock.calls.length
      const returned = turn.onAbort({ callId: 'x', steps } as never)
      expect(after).toHaveBeenCalledTimes(registered + 1)
      expect(vi.mocked(after).mock.calls.at(-1)![0]).toBeInstanceOf(Promise)
      await turn.end()
      return returned
    }
    // Never charged, never a reply row: only the marker.
    const expectMarkedNotCharged = (): void => {
      expect(charges).not.toHaveBeenCalled()
      expect(assistantInserts()).toEqual([])
      expect(cutOffInserts()).toEqual([CUT_OFF_INSERT])
    }

    it('after a completed step, before the next sends text: the exact step usage, logged only', async () => {
      model.plan = [
        { parts: toolStep(USAGE) },
        { parts: [{ type: 'stream-start', warnings: [] }, ABORT] },
      ]
      await runTurn()
      expect(model.calls).toBe(2)
      expectMarkedNotCharged()
      expect(usageLog()).toMatchObject({
        aborted: true,
        estimated: true,
        charged: false,
        cutStepChars: 0,
        cutStepOutputTokens: 0,
        weighted: 1200,
        completedStepUsage: [expect.objectContaining({ inputTokens: 1000, outputTokens: 200 })],
        completedStepFinishReasons: ['tool-calls'],
      })
      expect(usageLog()).not.toHaveProperty('refused')
      expect(usageLog()).not.toHaveProperty('failed')
    })

    it('mid-text in a single step: floor(chars / 4) output tokens at the tier multiplier, logged only', async () => {
      mockConvWhere.mockResolvedValueOnce([{ model: 'opus' }])
      const delivered = 'Sure, here is the fir' // 21 chars -> 5 tokens
      model.plan = [
        {
          parts: [
            { type: 'stream-start', warnings: [] },
            { type: 'text-start', id: 't1' },
            { type: 'text-delta', id: 't1', delta: delivered },
            ABORT,
          ],
        },
      ]
      await runTurn()
      expectMarkedNotCharged()
      expect(usageLog()).toMatchObject({
        aborted: true,
        estimated: true,
        cutStepChars: delivered.length,
        cutStepOutputTokens: 5,
        weighted: 10,
        tier: 'opus',
        completedStepUsage: [],
        completedStepFinishReasons: [],
      })
    })

    // #48 review: the SDK ends a cut turn with an `abort` part, which useChat
    // ignores, so the partial reply would show as a whole answer, with no Retry.
    it('the browser gets the plain error chunk ahead of the abort', async () => {
      model.plan = [
        {
          parts: [
            { type: 'stream-start', warnings: [] },
            { type: 'text-start', id: 't1' },
            { type: 'text-delta', id: 't1', delta: 'Sure, here is the fir' },
            ABORT,
          ],
        },
      ]
      const body = await runTurn()
      const errorChunk = JSON.stringify({ type: 'error', errorText: CHAT_STREAM_ERROR_MESSAGE })
      expect(body).toContain(errorChunk)
      expect(body.indexOf(errorChunk)).toBeLessThan(body.indexOf('"type":"abort"'))
      // Ahead of the error: useChat reads nothing after one (#897).
      const cutOffChunk = '{"type":"message-metadata","messageMetadata":{"cutOff":true}}'
      expect(body).toContain(cutOffChunk)
      expect(body.indexOf(cutOffChunk)).toBeLessThan(body.indexOf(errorChunk))
    })

    it('is bumped once: its settle bumps, the end of its generation does not', async () => {
      model.plan = [
        { parts: toolStep(USAGE) },
        { parts: [{ type: 'stream-start', warnings: [] }, ABORT] },
      ]
      await runTurn()
      expect(bumpConversationExpiryForUser).toHaveBeenCalledTimes(1)
    })

    // The marker goes in before the bump that ends the turn, so a Retry the
    // error chunk prompts (sent once the turn has ended, #883) finds it.
    it('stores its marker before the bump that ends the turn', async () => {
      model.plan = [{ parts: toolStep(USAGE) }, { parts: [ABORT] }]
      await runTurn()
      expect(cutOffInserts()).toEqual([CUT_OFF_INSERT])
      const markerCall = mockInsertValues.mock.calls.findIndex(
        ([row]) => (row as { role: string }).role === 'cut_off',
      )
      expect(mockInsertValues.mock.invocationCallOrder[markerCall]).toBeLessThan(
        vi.mocked(bumpConversationExpiryForUser).mock.invocationCallOrder[0]!,
      )
    })

    it('before the first token: no charge, usage still logged, the marker stored', async () => {
      model.plan = [{ parts: [{ type: 'stream-start', warnings: [] }, ABORT] }]
      await runTurn()
      expectMarkedNotCharged()
      expect(usageLog()).toMatchObject({ aborted: true, estimated: true, weighted: 0 })
      expect(bumpConversationExpiryForUser).toHaveBeenCalledWith('u1', CONVO_ID, expect.any(String))
    })

    it('a tool step done, the next cut mid-text: exact step 1 plus estimated step 2 output, ceiled once', async () => {
      const cached = { ...USAGE, inputTokens: { ...USAGE.inputTokens, total: 1005, cacheRead: 5 } }
      const delivered = 'Here is your balance so f' // 25 chars -> 6 tokens
      model.plan = [
        { parts: toolStep(cached) },
        {
          parts: [
            { type: 'stream-start', warnings: [] },
            { type: 'text-start', id: 't1' },
            { type: 'text-delta', id: 't1', delta: delivered },
            ABORT,
          ],
        },
      ]
      await runTurn()
      // 1000 + 5 * 0.1 + 200 = 1200.5 exact, + 6 estimated = 1206.5 -> 1207
      expectMarkedNotCharged()
      expect(usageLog()).toMatchObject({ cutStepChars: 25, cutStepOutputTokens: 6, weighted: 1207 })
    })

    it('counts only text-delta characters in the cut step, not reasoning or tool input', async () => {
      const delivered = 'Here it is: ' // 12 chars -> 3 tokens
      model.plan = [
        {
          parts: [
            { type: 'stream-start', warnings: [] },
            { type: 'reasoning-start', id: 'r1' },
            { type: 'reasoning-delta', id: 'r1', delta: 'Weighing the week ahead first.' },
            { type: 'reasoning-end', id: 'r1' },
            { type: 'text-start', id: 't1' },
            { type: 'text-delta', id: 't1', delta: delivered },
            { type: 'text-end', id: 't1' },
            { type: 'tool-input-start', id: 'c1', toolName: 'showLifeBalance' },
            { type: 'tool-input-delta', id: 'c1', delta: '{"categories":[{"label":"Work"' },
            ABORT,
          ],
        },
      ]
      await runTurn()
      expect(charges).not.toHaveBeenCalled()
      expect(usageLog()).toMatchObject({
        cutStepChars: delivered.length,
        cutStepOutputTokens: 3,
        weighted: 3,
      })
    })

    it('ceils the logged weight once across steps, not once per step', async () => {
      mockConvWhere.mockResolvedValueOnce([{ model: 'opus' }])
      const cached = { ...USAGE, inputTokens: { ...USAGE.inputTokens, total: 1002, cacheRead: 2 } }
      model.plan = [
        { parts: toolStep(cached) },
        { parts: toolStep(cached) },
        { parts: [{ type: 'stream-start', warnings: [] }, ABORT] },
      ]
      await runTurn()
      // Each step: 1000 + 2 * 0.1 + 200 = 1200.2, x2 (Opus) = 2400.4.
      // Ceiled once: 4800.8 -> 4801. Ceiled per step it would be 2401 + 2401 = 4802.
      expect(model.calls).toBe(3)
      expectMarkedNotCharged()
      expect(usageLog()).toMatchObject({ weighted: 4801 })
    })

    // #275 and #335: a refused or failed step is not weighed; its usage is
    // still logged as our cost. The SDK records a step only once its provider
    // stream closes, so these steps are handed to onAbort directly.
    it.each(['content-filter', 'error'])(
      "a completed step that finished '%s' is not weighed, but its usage is logged",
      async (finishReason) => {
        const returned = await abortUnsettledTurn([
          { usage: STEP_USAGE, finishReason: 'tool-calls' },
          { usage: STEP_USAGE, finishReason },
        ])
        expect(returned).toBeUndefined()
        expectMarkedNotCharged()
        expect(usageLog()).toMatchObject({
          aborted: true,
          weighted: 1200,
          completedStepUsage: [STEP_USAGE, STEP_USAGE],
          completedStepFinishReasons: ['tool-calls', finishReason],
        })
      },
    )

    // A serverless function may be frozen once the response has ended, so
    // the settle is handed to after() (waitUntil) rather than awaited. The
    // first after() is the turn's own generation (#48).
    it('hands the log, the marker and the expiry bump to after() as one promise', async () => {
      model.plan = [
        { parts: toolStep(USAGE) },
        { parts: [{ type: 'stream-start', warnings: [] }, ABORT] },
      ]
      await runTurn()
      expect(after).toHaveBeenCalledTimes(2)
      expect(vi.mocked(after).mock.calls[1]![0]).toBeInstanceOf(Promise)
      expectMarkedNotCharged()
      expect(bumpConversationExpiryForUser).toHaveBeenCalledWith('u1', CONVO_ID, expect.any(String))
    })

    it('registers with after() before onAbort yields, and does not await it', async () => {
      const returned = await abortUnsettledTurn([{ usage: STEP_USAGE, finishReason: 'tool-calls' }])
      expect(returned).toBeUndefined()
      expectMarkedNotCharged()
    })

    // The marker store is guarded like the reply's: a failure costs only the
    // marker (a reload then shows the question with Retry, as for a failed
    // turn), logged by name and conversation, and the expiry is still bumped.
    it('a marker store that throws is logged by name, and the expiry is still bumped', async () => {
      mockInsertValues.mockImplementation(async (row: { role: string }) => {
        if (row.role === 'cut_off') throw new Error('db down: secret detail')
        return []
      })
      try {
        model.plan = [
          { parts: toolStep(USAGE) },
          { parts: [{ type: 'stream-start', warnings: [] }, ABORT] },
        ]
        await runTurn()
      } finally {
        mockInsertValues.mockReset()
        mockInsertValues.mockResolvedValue([])
      }
      expect(errorLogs(MARKER_FAILED)).toEqual([{ errorName: 'Error', conversationId: CONVO_ID }])
      expect(charges).not.toHaveBeenCalled()
      expect(bumpConversationExpiryForUser).toHaveBeenCalledWith('u1', CONVO_ID, expect.any(String))
      expect(releaseTurn).toHaveBeenCalledExactlyOnceWith(1)
    })

    // #390: the turn is already marked settled when its weight is worked out,
    // so a throw there must not lose the marker or the bump, nor go unlogged.
    describe('a settle step that throws (#390)', () => {
      it('a step whose usage cannot be weighed is logged by name, and the rest is still weighed', async () => {
        // No inputTokenDetails: weighing this step throws a TypeError.
        await abortUnsettledTurn([
          { usage: STEP_USAGE, finishReason: 'tool-calls' },
          { usage: { outputTokens: 50 }, finishReason: 'tool-calls' },
        ])
        expect(errorLogs('Failed to weigh a cancelled step — step not charged')).toEqual([
          { errorName: 'TypeError' },
        ])
        expect(usageLog()).toMatchObject({ weighted: 1200 })
        expectMarkedNotCharged()
        expect(bumpConversationExpiryForUser).toHaveBeenCalledWith(
          'u1',
          CONVO_ID,
          expect.any(String),
        )
      })

      it('an after() that throws is logged by name, and the marker and bump still run', async () => {
        const turn = await startUnsettledTurn()
        vi.mocked(after).mockImplementationOnce(() => {
          throw new RangeError('after outside a request scope: secret detail')
        })
        expect(() =>
          turn.onAbort({
            callId: 'x',
            steps: [{ usage: STEP_USAGE, finishReason: 'tool-calls' }],
          } as never),
        ).not.toThrow()
        await vi.waitFor(() =>
          expect(bumpConversationExpiryForUser).toHaveBeenCalledWith(
            'u1',
            CONVO_ID,
            expect.any(String),
          ),
        )
        expect(errorLogs('Failed to register cancelled-turn settle with after()')).toEqual([
          { errorName: 'RangeError' },
        ])
        expectMarkedNotCharged()
        // The turn is settled: its end bumps nothing more.
        await turn.end()
        expect(bumpConversationExpiryForUser).toHaveBeenCalledTimes(1)
      })
    })

    // #433: the two review minors on #390. The settle work is one promise, so
    // a throw early in it must not skip what follows, and when after() did not
    // take it, nothing else would handle its rejection.
    describe('settle work that throws (#433)', () => {
      it('a usage log that throws is logged by name, and the marker and bump still run', async () => {
        vi.mocked(logger.info).mockImplementationOnce(() => {
          throw new RangeError('log transport down: secret detail')
        })
        await abortUnsettledTurn([{ usage: STEP_USAGE, finishReason: 'tool-calls' }])
        expect(errorLogs('Failed to log chat token usage')).toEqual([{ errorName: 'RangeError' }])
        expectMarkedNotCharged()
        expect(bumpConversationExpiryForUser).toHaveBeenCalledWith(
          'u1',
          CONVO_ID,
          expect.any(String),
        )
      })

      // #460: a bump whose failure log throws no longer rejects the work at
      // all, so the rejection handler above has nothing to catch here.
      it('a failed bump whose log throws, after after() threw: the work does not reject', async () => {
        const BUMP_FAILED = 'Failed to bump conversation expiry'
        const unhandled = vi.fn()
        process.on('unhandledRejection', unhandled)
        try {
          const turn = await startUnsettledTurn()
          vi.mocked(logger.error).mockClear()
          vi.mocked(after).mockImplementationOnce(() => {
            throw new RangeError('after outside a request scope')
          })
          vi.mocked(bumpConversationExpiryForUser).mockRejectedValueOnce(new Error('bump failed'))
          vi.mocked(logger.error).mockImplementation((_fields: unknown, msg?: unknown) => {
            if (msg === BUMP_FAILED) throw new EvalError('log transport down: secret detail')
          })
          turn.onAbort({
            callId: 'x',
            steps: [{ usage: STEP_USAGE, finishReason: 'tool-calls' }],
          } as never)
          await vi.waitFor(() =>
            expect(bumpConversationExpiryForUser).toHaveBeenCalledWith(
              'u1',
              CONVO_ID,
              expect.any(String),
            ),
          )
          expectMarkedNotCharged()
          // Unhandled rejections are reported on a later macrotask.
          await new Promise((resolve) => setTimeout(resolve, 0))
          expect(errorLogs('Cancelled-turn settle failed')).toEqual([])
          expect(unhandled).not.toHaveBeenCalled()
          await turn.end()
        } finally {
          process.off('unhandledRejection', unhandled)
          vi.mocked(logger.error).mockReset()
        }
      })
    })

    // #460: a logger that threw in a settle step's catch block rejected the
    // work and skipped the expiry bump.
    describe('older settle logs that throw (#460)', () => {
      // Only the settle's own log breaks: the provider error before it must
      // still log, or the turn never reaches onAbort.
      const breakLog = (message: string): void => {
        vi.mocked(logger.error).mockImplementation((_fields: unknown, msg?: unknown) => {
          if (msg === message) throw new EvalError('log transport down: secret detail')
        })
      }

      it('a failed marker store whose log throws: the expiry still bumped', async () => {
        mockInsertValues.mockImplementation(async (row: { role: string }) => {
          if (row.role === 'cut_off') throw new Error('db down')
          return []
        })
        breakLog(MARKER_FAILED)
        try {
          // after() holds the work; it must resolve, not reject.
          await abortUnsettledTurn([{ usage: STEP_USAGE, finishReason: 'tool-calls' }])
        } finally {
          vi.mocked(logger.error).mockReset()
          mockInsertValues.mockReset()
          mockInsertValues.mockResolvedValue([])
        }
        expect(charges).not.toHaveBeenCalled()
        expect(bumpConversationExpiryForUser).toHaveBeenCalledWith(
          'u1',
          CONVO_ID,
          expect.any(String),
        )
      })

      it('a failed bump whose log throws: the work after() holds still resolves', async () => {
        vi.mocked(bumpConversationExpiryForUser).mockRejectedValueOnce(new Error('bump failed'))
        breakLog('Failed to bump conversation expiry')
        try {
          await abortUnsettledTurn([{ usage: STEP_USAGE, finishReason: 'tool-calls' }])
        } finally {
          vi.mocked(logger.error).mockReset()
        }
        expectMarkedNotCharged()
        expect(bumpConversationExpiryForUser).toHaveBeenCalledTimes(1)
      })
    })

    // #523: the usage log reads each completed step's usage. That read ran
    // before the log's guard, so a step whose usage getter throws rejected the
    // work and skipped what followed it.
    describe('a step whose usage cannot be read (#523)', () => {
      const unreadableStep = (finishReason: string): object => ({
        get usage(): never {
          throw new TypeError('usage unreadable: secret detail')
        },
        finishReason,
      })

      it.each(['tool-calls', 'content-filter'])(
        "a '%s' step: the usage log is lost by name, the marker stored once, the expiry bumped",
        async (finishReason) => {
          await abortUnsettledTurn([
            { usage: STEP_USAGE, finishReason: 'tool-calls' },
            unreadableStep(finishReason),
          ])
          expect(errorLogs('Failed to log chat token usage')).toEqual([{ errorName: 'TypeError' }])
          expectMarkedNotCharged()
          expect(bumpConversationExpiryForUser).toHaveBeenCalledTimes(1)
          expect(bumpConversationExpiryForUser).toHaveBeenCalledWith(
            'u1',
            CONVO_ID,
            expect.any(String),
          )
          expect(errorLogs('Cancelled-turn settle failed')).toEqual([])
        },
      )
    })

    // #433 follow-up: the guards log what they caught, and a logger that
    // throws there too must not undo them (a double fault).
    describe('settle guards whose own error log throws', () => {
      it('after() throws and every error log throws: marked once, bumped, nothing unhandled', async () => {
        const unhandled = vi.fn()
        process.on('unhandledRejection', unhandled)
        try {
          const turn = await startUnsettledTurn()
          vi.mocked(after).mockImplementationOnce(() => {
            throw new RangeError('after outside a request scope')
          })
          // The bump fails and the log of that failure throws: the work rejects.
          vi.mocked(bumpConversationExpiryForUser).mockRejectedValueOnce(new Error('bump failed'))
          vi.mocked(logger.error).mockImplementation(() => {
            throw new EvalError('log transport down: secret detail')
          })
          expect(() =>
            turn.onAbort({
              callId: 'x',
              steps: [
                { usage: STEP_USAGE, finishReason: 'tool-calls' },
                { usage: { outputTokens: 50 }, finishReason: 'tool-calls' },
              ],
            } as never),
          ).not.toThrow()
          await vi.waitFor(() =>
            expect(bumpConversationExpiryForUser).toHaveBeenCalledWith(
              'u1',
              CONVO_ID,
              expect.any(String),
            ),
          )
          expectMarkedNotCharged()
          // Unhandled rejections are reported on a later macrotask.
          await new Promise((resolve) => setTimeout(resolve, 0))
          expect(unhandled).not.toHaveBeenCalled()
          await turn.end()
        } finally {
          process.off('unhandledRejection', unhandled)
          vi.mocked(logger.error).mockReset()
        }
      })
    })
  })

  // #48: a page that reloads (or a browser that leaves) mid-reply no longer
  // ends the turn. The reply is generated to its end under after(), stored
  // once and charged once, in full, through onEnd.
  describe('a client that leaves mid-reply (#48)', () => {
    const FIRST = 'Here is the start. '
    const REST = 'And the rest of the plan.'
    const textUntilLeave = (rest: readonly unknown[]): unknown[] => [
      { type: 'stream-start', warnings: [] },
      { type: 'text-start', id: 't1' },
      { type: 'text-delta', id: 't1', delta: FIRST },
      ...rest,
    ]
    const finishedAfterLeave = (backlog = 0): unknown[] =>
      textUntilLeave([
        // Reasoning parts: enough to back the pipeline up behind a reader
        // that stopped reading, and never part of the stored reply.
        ...(backlog > 0 ? [{ type: 'reasoning-start', id: 'r1' }] : []),
        ...Array.from({ length: backlog }, () => ({
          type: 'reasoning-delta',
          id: 'r1',
          delta: 'Weighing the week ahead. ',
        })),
        LEAVE,
        ...(backlog > 0 ? [{ type: 'reasoning-end', id: 'r1' }] : []),
        { type: 'text-delta', id: 't1', delta: REST },
        { type: 'text-end', id: 't1' },
        { type: 'finish', finishReason: { unified: 'stop', raw: 'end_turn' }, usage: USAGE },
      ])
    // The same reply, with no client leaving.
    const finishedInPlace = (): unknown[] =>
      textUntilLeave([
        { type: 'text-delta', id: 't1', delta: REST },
        { type: 'text-end', id: 't1' },
        { type: 'finish', finishReason: { unified: 'stop', raw: 'end_turn' }, usage: USAGE },
      ])
    const BACKLOG_PARTS = 500
    const STALL_MS = 50
    const pause = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, STALL_MS))
    const usageLogs = (): unknown[] =>
      vi
        .mocked(logger.info)
        .mock.calls.filter(([, msg]) => msg === 'chat token usage')
        .map(([fields]) => fields)

    // Reads until `until` has arrived (nothing at all when it is absent).
    const readUntil = async (until?: string): Promise<ReadableStreamDefaultReader> => {
      const reader = (await startTurn()).body!.getReader()
      const decoder = new TextDecoder()
      let seen = ''
      while (until !== undefined && !seen.includes(until)) {
        const { value, done } = await reader.read()
        if (done) throw new Error('the stream ended before the client left')
        seen += decoder.decode(value, { stream: true })
      }
      return reader
    }
    // Leaves as a reloading browser does: the request's signal aborts and the
    // body is cancelled. Then the turn's own work, held by after(), runs out.
    const leave = async (
      reader: ReadableStreamDefaultReader,
      order: 'abort first' | 'cancel first' = 'abort first',
    ): Promise<void> => {
      if (order === 'abort first') model.client.abort()
      await reader.cancel()
      if (order === 'cancel first') model.client.abort()
      await vi.waitFor(() => expect(bumpConversationExpiryForUser).toHaveBeenCalled())
      await Promise.all(afterTasks)
    }
    const expectStoredAndChargedOnce = (charged: number): void => {
      expect(assistantInserts()).toEqual([
        [{ conversationId: CONVO_ID, role: 'assistant', content: `${FIRST}${REST}` }],
      ])
      expect(charges).toHaveBeenCalledTimes(1)
      expect(charges).toHaveBeenCalledWith('u1', charged)
      expect(usageLogs()).toEqual([expect.not.objectContaining({ aborted: true })])
      expect(bumpConversationExpiryForUser).toHaveBeenCalledTimes(1)
    }

    // #883: the deadline runs from the start of the request, as maxDuration
    // does, so a slow setup can't leave the settle after it too little time.
    it('streamText gets the turn deadline less the setup time, not the request signal', async () => {
      const SETUP_MS = 40_000
      const startedAt = Date.now()
      const now = vi
        .spyOn(Date, 'now')
        .mockReturnValueOnce(startedAt)
        .mockReturnValue(startedAt + SETUP_MS)
      model.plan = [{ parts: finishedInPlace() }]
      try {
        await runTurn()
      } finally {
        now.mockRestore()
      }
      const options = vi.mocked(streamText).mock.calls[0]![0]
      expect(options.abortSignal).toBeUndefined()
      expect(options.timeout).toBe(CHAT_TURN_DEADLINE_MS - SETUP_MS)
    })

    it('hands the generation to after() before the response is read', async () => {
      model.plan = [{ parts: finishedInPlace() }]
      await startTurn()
      expect(after).toHaveBeenCalledTimes(1)
      const generation = vi.mocked(after).mock.calls[0]![0]
      expect(generation).toBeInstanceOf(Promise)
      // The turn runs out with no reader at all, so it lands before the next test.
      await generation
      await vi.waitFor(() => expect(bumpConversationExpiryForUser).toHaveBeenCalledTimes(1))
      expect(assistantInserts()).toHaveLength(1)
    })

    it.each(['abort first', 'cancel first'] as const)(
      'mid-text (%s): the whole reply is stored once and charged once',
      async (order) => {
        model.plan = [{ parts: finishedAfterLeave() }]
        await leave(await readUntil(FIRST), order)
        expectStoredAndChargedOnce(1200)
      },
    )

    it('after it stopped reading (backpressure, #358): stored once, charged once', async () => {
      mockConvWhere.mockResolvedValueOnce([{ model: 'opus' }])
      model.plan = [{ parts: finishedAfterLeave(BACKLOG_PARTS) }]
      const reader = await readUntil(FIRST)
      await pause()
      await leave(reader)
      // (1000 + 200) x 2 (Opus)
      expectStoredAndChargedOnce(2400)
    })

    it('before any text: the reply still lands', async () => {
      model.plan = [
        {
          parts: [
            { type: 'stream-start', warnings: [] },
            LEAVE,
            { type: 'text-start', id: 't1' },
            { type: 'text-delta', id: 't1', delta: `${FIRST}${REST}` },
            { type: 'text-end', id: 't1' },
            { type: 'finish', finishReason: { unified: 'stop', raw: 'end_turn' }, usage: USAGE },
          ],
        },
      ]
      await leave(await readUntil())
      expectStoredAndChargedOnce(1200)
    })

    it('a tool step done, the next mid-text: both steps run and are charged once', async () => {
      model.plan = [
        {
          parts: [
            { type: 'stream-start', warnings: [] },
            {
              type: 'tool-call',
              toolCallId: 'c1',
              toolName: 'showLifeBalance',
              input: JSON.stringify({ categories: [{ label: 'Work', minutes: 60 }] }),
            },
            {
              type: 'finish',
              finishReason: { unified: 'tool-calls', raw: 'tool_use' },
              usage: USAGE,
            },
          ],
        },
        { parts: finishedAfterLeave() },
      ]
      await leave(await readUntil(FIRST))
      expect(model.calls).toBe(2)
      // Two steps of 1000 + 200, summed by the SDK.
      expectStoredAndChargedOnce(2400)
    })

    // after() needs a live request scope; outside one the turn still streams
    // to the reader, and the failure is logged by name only.
    it('an after() that throws is logged by name, and a read turn still lands', async () => {
      vi.mocked(after).mockImplementationOnce(() => {
        throw new RangeError('after outside a request scope: secret detail')
      })
      model.plan = [{ parts: finishedInPlace() }]
      await runTurn()
      expect(
        vi
          .mocked(logger.error)
          .mock.calls.filter(([, msg]) => msg === 'Failed to register the chat turn with after()')
          .map(([fields]) => fields),
      ).toEqual([{ errorName: 'RangeError' }])
      expectStoredAndChargedOnce(1200)
    })

    // #360: onEnd's reply row, charge, bump and lock release are after()'s own
    // work from the moment onEnd starts, not only through the generation, so
    // no end of the stream before they land can let a freeze drop the charge.
    describe("onEnd's settle (#360)", () => {
      const SETTLE_AFTER_FAILED = 'Failed to register the chat turn settle with after()'
      // The turn's generation is after()'s first task; onEnd's settle its second.
      const SETTLE_TASK = 1

      it('is handed to after() as one promise before its charged write starts', async () => {
        model.plan = [{ parts: finishedInPlace() }]
        await runTurn()
        expect(after).toHaveBeenCalledTimes(2)
        expect(vi.mocked(after).mock.calls[SETTLE_TASK]![0]).toBeInstanceOf(Promise)
        expect(vi.mocked(after).mock.invocationCallOrder[SETTLE_TASK]).toBeLessThan(
          charges.mock.invocationCallOrder[0]!,
        )
        expectStoredAndChargedOnce(1200)
        expect(releaseTurn).toHaveBeenCalledExactlyOnceWith(1)
      })

      it('an after() that throws for it is logged by name; the reply is stored and charged once', async () => {
        vi.mocked(after)
          .mockImplementationOnce((task) => void afterTasks.push(task))
          .mockImplementationOnce(() => {
            throw new RangeError('after outside a request scope: secret detail')
          })
        model.plan = [{ parts: finishedInPlace() }]
        await runTurn()
        expect(
          vi
            .mocked(logger.error)
            .mock.calls.filter(([, msg]) => msg === SETTLE_AFTER_FAILED)
            .map(([fields]) => fields),
        ).toEqual([{ errorName: 'RangeError' }])
        expectStoredAndChargedOnce(1200)
        expect(releaseTurn).toHaveBeenCalledExactlyOnceWith(1)
      })
    })
  })

  // The SDK runs onEnd or onAbort, never both; the route still settles a turn
  // once, so a second callback can neither charge nor store again. Each case
  // is a second callback that, unguarded, would charge.
  describe('a turn settles once', () => {
    const routeOptions = (): Parameters<typeof streamText>[0] =>
      vi.mocked(streamText).mock.calls[0]![0]

    it('onEnd after onAbort charges and stores nothing more', async () => {
      model.plan = [
        {
          parts: [
            { type: 'stream-start', warnings: [] },
            { type: 'text-start', id: 't1' },
            { type: 'text-delta', id: 't1', delta: 'Sure, here is the fir' },
            ABORT,
          ],
        },
      ]
      await runTurn()
      // A finished last call, so this onEnd is a turn that would be charged.
      routeOptions().onLanguageModelCallEnd?.({} as never)
      await routeOptions().onEnd?.({
        responseMessages: [{ role: 'assistant', content: 'Sure, here is the fir' }],
        usage: { inputTokenDetails: { noCacheTokens: 1000 }, outputTokens: 200 },
        finishReason: 'stop',
      } as never)
      // The cut turn is never charged (#894), and onEnd charges nothing.
      expect(charges).not.toHaveBeenCalled()
      // Only the cut turn's own marker: onEnd stores no reply.
      expect(assistantInserts()).toEqual([])
      expect(cutOffInserts()).toEqual([CUT_OFF_INSERT])
    })

    it('onAbort after onEnd charges nothing more', async () => {
      model.plan = [
        {
          parts: [
            { type: 'stream-start', warnings: [] },
            { type: 'text-start', id: 't1' },
            { type: 'text-delta', id: 't1', delta: 'All done.' },
            { type: 'text-end', id: 't1' },
            { type: 'finish', finishReason: { unified: 'stop', raw: 'end_turn' }, usage: USAGE },
          ],
        },
      ]
      await runTurn()
      await routeOptions().onAbort?.({
        callId: 'x',
        steps: [
          {
            usage: { inputTokenDetails: { noCacheTokens: 1000 }, outputTokens: 200 },
            finishReason: 'stop',
          },
        ],
      } as never)
      await Promise.all(afterTasks)
      expect(charges).toHaveBeenCalledTimes(1)
      expect(charges).toHaveBeenCalledWith('u1', 1200)
    })
  })
  // #48 review: one turn per user is in flight. The balance is read before a
  // turn and charged after it, so a second turn started meanwhile would run
  // on the same credit. The lock is taken before the user row is stored and
  // released at the very end of the turn, after its charge and its bump.
  describe('one turn per user in flight', () => {
    const reply = (text: string): unknown[] => [
      { type: 'stream-start', warnings: [] },
      { type: 'text-start', id: 't1' },
      { type: 'text-delta', id: 't1', delta: text },
      { type: 'text-end', id: 't1' },
      { type: 'finish', finishReason: { unified: 'stop', raw: 'end_turn' }, usage: USAGE },
    ]
    const releasedAfter = (mock: { mock: { invocationCallOrder: number[] } }): void => {
      expect(releaseTurn.mock.invocationCallOrder[0]).toBeGreaterThan(
        mock.mock.invocationCallOrder.at(-1)!,
      )
    }

    it('a stored, charged reply releases the lock once, after its charge and bump', async () => {
      model.plan = [{ parts: reply('All done.') }]
      await runTurn()
      expect(charges).toHaveBeenCalledTimes(1)
      expect(releaseTurn).toHaveBeenCalledExactlyOnceWith(1)
      releasedAfter(charges)
      releasedAfter(vi.mocked(bumpConversationExpiryForUser))
      expect(turnLock.holder).toBeNull()
    })

    // after() takes the turn's generation first; with no request scope it
    // throws, and the turn runs on regardless, so its end still frees the lock.
    it('an after() that throws for the generation still releases it once', async () => {
      vi.mocked(after).mockImplementationOnce(() => {
        throw new RangeError('after outside a request scope')
      })
      model.plan = [{ parts: reply('All done.') }]
      await runTurn()
      await vi.waitFor(() => expect(releaseTurn).toHaveBeenCalledExactlyOnceWith(1))
      releasedAfter(charges)
      expect(turnLock.holder).toBeNull()
    })

    it('a provider error after some text releases it once', async () => {
      model.plan = [
        {
          parts: [
            { type: 'stream-start', warnings: [] },
            { type: 'text-start', id: 't1' },
            { type: 'text-delta', id: 't1', delta: 'Sure, here' },
            { type: 'error', error: new Error(PROVIDER_ERROR_TEXT) },
          ],
        },
      ]
      await runTurn()
      expect(releaseTurn).toHaveBeenCalledExactlyOnceWith(1)
      expect(turnLock.holder).toBeNull()
    })

    it('a first provider call that fails before any output releases it once', async () => {
      model.plan = [{ throws: new Error(PROVIDER_ERROR_TEXT) }]
      await runTurn()
      expect(releaseTurn).toHaveBeenCalledExactlyOnceWith(1)
      releasedAfter(vi.mocked(bumpConversationExpiryForUser))
      expect(turnLock.holder).toBeNull()
    })

    it('a turn its deadline cuts short releases it once, after its marker is stored', async () => {
      model.plan = [
        {
          parts: [
            { type: 'stream-start', warnings: [] },
            { type: 'text-start', id: 't1' },
            { type: 'text-delta', id: 't1', delta: 'Sure, here is the fir' },
            ABORT,
          ],
        },
      ]
      await runTurn()
      expect(charges).not.toHaveBeenCalled()
      expect(cutOffInserts()).toEqual([CUT_OFF_INSERT])
      expect(releaseTurn).toHaveBeenCalledExactlyOnceWith(1)
      releasedAfter(mockInsertValues)
      releasedAfter(vi.mocked(bumpConversationExpiryForUser))
      expect(turnLock.holder).toBeNull()
    })

    // A Retry after a dropped connection, or a second tab: the first turn is
    // still running, so the second asks nothing, stores nothing and pays nothing.
    it('a second POST while the first is in flight gets 409: no model call, no charge', async () => {
      let finish!: () => void
      const hold = new Promise<void>((resolve) => {
        finish = resolve
      })
      model.plan = [{ throws: new Error(PROVIDER_ERROR_TEXT), hold }, { parts: reply('Hi.') }]
      const first = await startTurn()
      // The SDK starts the model call after the response is returned.
      await vi.waitFor(() => expect(model.calls).toBe(1))
      const userRows = mockInsertValues.mock.calls.length

      const second = await startTurn()
      expect(second.status).toBe(409)
      // The turn in flight is this conversation's: the client offers a reload.
      expect(await second.json()).toEqual({ error: 'turn_in_flight', here: true })
      expect(streamText).toHaveBeenCalledTimes(1)
      expect(model.calls).toBe(1)
      expect(mockInsertValues.mock.calls.length).toBe(userRows)
      expect(charges).not.toHaveBeenCalled()
      expect(releaseTurn).not.toHaveBeenCalled()

      // The first turn ends; only then may the user start another.
      finish()
      await first.text()
      await Promise.all(afterTasks)
      expect(releaseTurn).toHaveBeenCalledExactlyOnceWith(1)
      expect(await runTurn()).toContain('Hi.')
      expect(model.calls).toBe(2)
      expect(charges).toHaveBeenCalledTimes(1)
    })

    // #883: the browser offers Retry as soon as an error chunk arrives. Sent
    // before the turn's end has freed the lock, that Retry would meet the
    // lock's own 409 ("Cy is still answering"), a dead end for a turn that is
    // over. So every streamed error waits for the lock's release. The bump
    // before the release is slowed here, so an early error chunk would show.
    describe('a streamed error reaches the browser only once the lock is free (#883)', () => {
      const SLOW_BUMP_MS = 50
      const textSoFar = [
        { type: 'stream-start', warnings: [] },
        { type: 'text-start', id: 't1' },
        { type: 'text-delta', id: 't1', delta: 'Sure, here is the fir' },
      ]
      const cases = [
        {
          name: 'a provider error after some text',
          first: {
            parts: [...textSoFar, { type: 'error', error: new Error(PROVIDER_ERROR_TEXT) }],
          },
        },
        { name: 'a first call that fails before any output', first: { throws: new Error('down') } },
        {
          name: "a stream cut off by finish 'interrupted'",
          first: {
            parts: [
              ...textSoFar,
              {
                type: 'finish',
                finishReason: { unified: 'interrupted', raw: undefined },
                usage: USAGE,
              },
            ],
          },
        },
        { name: 'a stream cut off with no finish part', first: { parts: textSoFar } },
        { name: 'a provider stream that throws', first: { parts: [...textSoFar, DROP] } },
        { name: 'a turn its deadline cut short', first: { parts: [...textSoFar, ABORT] } },
        {
          name: 'a reply with no text',
          first: {
            parts: [
              { type: 'stream-start', warnings: [] },
              {
                type: 'finish',
                finishReason: { unified: 'length', raw: 'max_tokens' },
                usage: USAGE,
              },
            ],
          },
        },
      ]

      // Reads the body until its error chunk arrives, then stops reading.
      const readUntilError = async (res: Response): Promise<void> => {
        const reader = res.body!.getReader()
        const decoder = new TextDecoder()
        let text = ''
        for (;;) {
          const { value, done } = await reader.read()
          if (done) throw new Error('the stream ended with no error chunk')
          text += decoder.decode(value, { stream: true })
          if (text.includes('"type":"error"')) break
        }
        await reader.cancel()
      }

      it.each(cases)('$name: a Retry sent on its error chunk is answered', async ({ first }) => {
        vi.mocked(bumpConversationExpiryForUser).mockImplementationOnce(
          () => new Promise((resolve) => setTimeout(resolve, SLOW_BUMP_MS)),
        )
        model.plan = [first, { parts: reply('Hi.') }]
        await readUntilError(await startTurn())
        expect(releaseTurn).toHaveBeenCalledExactlyOnceWith(1)
        const retried = await startTurn()
        expect(retried.status).toBe(200)
        expect(await retried.text()).toContain('Hi.')
        await Promise.all(afterTasks)
        expect(model.calls).toBe(2)
      })

      // #898: the wait is bounded. A turn whose end hangs would otherwise hold
      // its error part, and the browser's Retry, until the function's limit.
      // At ERROR_PART_WAIT_MS (on fake timers) the part goes out, the lock
      // still held, and that is logged; the turn still ends later.
      it('an error part whose turn has not ended is sent once the wait runs out (#898)', async () => {
        let bumped!: () => void
        vi.mocked(bumpConversationExpiryForUser).mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              bumped = () => resolve(undefined)
            }),
        )
        model.plan = [cases[0]!.first]
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
        try {
          let sent = false
          const reading = readUntilError(await startTurn()).then(() => {
            sent = true
          })
          await vi.advanceTimersByTimeAsync(ERROR_PART_WAIT_MS - 1)
          expect(sent).toBe(false)
          await vi.advanceTimersByTimeAsync(1)
          await reading
        } finally {
          vi.useRealTimers()
        }
        expect(releaseTurn).not.toHaveBeenCalled()
        expect(logger.info).toHaveBeenCalledWith(
          { conversationId: CONVO_ID },
          'chat turn end told before the turn had ended',
        )
        bumped()
        await Promise.all(afterTasks)
        expect(releaseTurn).toHaveBeenCalledExactlyOnceWith(1)
      })

      it("a reply's text is not held back while its turn is still ending", async () => {
        let bumped!: () => void
        vi.mocked(bumpConversationExpiryForUser).mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              bumped = () => resolve(undefined)
            }),
        )
        model.plan = [{ parts: reply('All done.') }]
        const reader = (await startTurn()).body!.getReader()
        const decoder = new TextDecoder()
        let text = ''
        while (!text.includes('All done.')) {
          const { value } = await reader.read()
          text += decoder.decode(value, { stream: true })
        }
        await vi.waitFor(() => expect(bumped).toBeDefined())
        expect(releaseTurn).not.toHaveBeenCalled()
        bumped()
        while (!(await reader.read()).done);
        await Promise.all(afterTasks)
        expect(releaseTurn).toHaveBeenCalledExactlyOnceWith(1)
      })
    })
  })
})
