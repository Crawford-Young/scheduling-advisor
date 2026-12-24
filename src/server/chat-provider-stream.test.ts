// The provider stream wrapper on its own: what it passes on, how it ends a
// stream that was cut, and what it leaves to the SDK. The route's side of it
// is tests/unit/server/api/chat-stream-error.test.ts.
import { describe, it, expect, vi } from 'vitest'
import { MockLanguageModelV4 } from 'ai/test'
import {
  endCutStream,
  ProviderStreamCutError,
  withCutStreamsEnded,
} from '@/server/chat-provider-stream'

type ProviderStream = Parameters<typeof endCutStream>[0]
type Part = ProviderStream extends ReadableStream<infer P> ? P : never

const TEXT: Part = { type: 'text-delta', id: 't1', delta: 'Sure' }
const FINISH: Part = {
  type: 'finish',
  finishReason: { unified: 'stop', raw: 'end_turn' },
  usage: {
    inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
    outputTokens: { total: 1, text: 1, reasoning: 0 },
  },
}
const FAILED: Part = { type: 'error', error: new Error('overloaded') }
const LOST = new TypeError('terminated')

/** Sends the parts one per read, then throws `lost`, or closes without it. */
function provider(parts: readonly Part[], lost?: Error): ProviderStream {
  const left = [...parts]
  return new ReadableStream<Part>({
    pull(controller) {
      const next = left.shift()
      if (next) controller.enqueue(next)
      else if (lost) controller.error(lost)
      else controller.close()
    },
  })
}

async function read(stream: ProviderStream): Promise<Part[]> {
  const parts: Part[] = []
  const reader = stream.getReader()
  for (;;) {
    const { done, value } = await reader.read()
    if (done) return parts
    parts.push(value)
  }
}

const cutBy = (cause: unknown): unknown => ({
  type: 'error',
  error: expect.objectContaining({ name: 'ProviderStreamCutError', cause }),
})

describe('endCutStream', () => {
  it.each([
    ['throws after some text', [TEXT], LOST, [TEXT, cutBy(LOST)]],
    ['throws before any part', [], LOST, [cutBy(LOST)]],
    ['closes with no finish part', [TEXT], undefined, [TEXT, cutBy(undefined)]],
    ['finishes', [TEXT, FINISH], undefined, [TEXT, FINISH]],
    ['throws after its finish part', [TEXT, FINISH], LOST, [TEXT, FINISH]],
    ['fails with an error part', [TEXT, FAILED], undefined, [TEXT, FAILED]],
    ['throws after its error part', [TEXT, FAILED], LOST, [TEXT, FAILED]],
  ])('a stream that %s', async (_name, parts, lost, expected) => {
    expect(await read(endCutStream(provider(parts, lost)))).toEqual(expected)
  })

  it('leaves a throw after the deadline fired to the SDK, which ends the turn as cut', async () => {
    const deadline = new AbortController()
    deadline.abort()
    await expect(read(endCutStream(provider([TEXT], LOST), deadline.signal))).rejects.toBe(LOST)
  })

  it('cancels the provider when the turn stops reading', async () => {
    const cancel = vi.fn()
    await endCutStream(new ReadableStream<Part>({ cancel })).cancel('done')
    expect(cancel).toHaveBeenCalledExactlyOnceWith('done')
  })
})

describe('withCutStreamsEnded', () => {
  it('ends the cut streams of the model it wraps, and keeps its identity', async () => {
    const model = new MockLanguageModelV4({
      provider: 'anthropic',
      modelId: 'sonnet',
      doStream: async () => ({ stream: provider([TEXT], LOST), request: { body: 'sent' } }),
    })
    const wrapped = withCutStreamsEnded(model)
    if (typeof wrapped === 'string') throw new Error('expected a model')
    expect(wrapped).toMatchObject({ provider: 'anthropic', modelId: 'sonnet' })
    const result = await wrapped.doStream({ prompt: [] })
    expect(result).toMatchObject({ request: { body: 'sent' } })
    const parts = await read(result.stream as ProviderStream)
    expect(parts.at(-1)).toMatchObject({ error: expect.any(ProviderStreamCutError) })
  })

  it('leaves a gateway model id as it is', () => {
    expect(withCutStreamsEnded('anthropic/some-model')).toBe('anthropic/some-model')
  })
})
