// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// The lines of a reply (docs/agents/api-v1.md, "Chats"): what each event of a
// turn becomes, the `waiting` lines, and the one `end`.

vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), error: vi.fn() } }))

import {
  CHAT_WAITING_SECONDS,
  chatStreamLineSchema,
  type ApiChatStreamLine,
} from '@/lib/api-v1/contract'
import { logger } from '@/lib/logger'
import type { NewChatCard } from '@/server/api-v1/chat-cards'
import { endLine, turnLines } from '@/server/api-v1/chat-stream'
import type { TurnEvent } from '@/server/chat-turn-answer'

const SILENCE_MS = CHAT_WAITING_SECONDS * 1_000
const UUID = /^[0-9a-f-]{36}$/
const CARD: NewChatCard = {
  kind: 'add_event',
  action: 'add',
  title: 'Swim',
  before: [],
  lines: ['Mon 09:00'],
  notes: [],
  proposal: { title: 'Swim' },
}
const TOOL: TurnEvent = {
  type: 'tool',
  toolCallId: 'call-1',
  toolName: 'proposeEvent',
  input: { secret: 1 },
  output: { title: 'Swim' },
}
const END: TurnEvent = { type: 'end', how: 'done' }

/** A turn the test feeds by hand. */
function fed() {
  let source!: ReadableStreamDefaultController<TurnEvent>
  const cancelled = vi.fn()
  const events = new ReadableStream<TurnEvent>({
    start: (controller) => void (source = controller),
    cancel: cancelled,
  })
  return { events, source, cancelled }
}

/** Reads `stream` on its own; `lines` grows as they come, each held to the contract. */
function reading(stream: ReadableStream<Uint8Array>) {
  const lines: ApiChatStreamLine[] = []
  const reader = stream.getReader()
  const done = (async () => {
    const decoder = new TextDecoder()
    for (let next = await reader.read(); !next.done; next = await reader.read()) {
      const text = decoder.decode(next.value)
      expect(text.endsWith('\n')).toBe(true)
      const line: unknown = JSON.parse(text)
      lines.push(chatStreamLineSchema.parse(line))
      expect(lines.at(-1)).toEqual(line)
    }
  })()
  return { lines, done, reader }
}

const draw = vi.fn<(tool: { readonly toolName: string }) => Promise<readonly NewChatCard[]>>()

beforeEach(() => {
  vi.useFakeTimers()
  vi.resetAllMocks()
  draw.mockResolvedValue([])
})
afterEach(() => {
  expect(vi.getTimerCount()).toBe(0)
  vi.useRealTimers()
})

describe('turnLines', () => {
  it('waits first, then gives the text, the cards and one end', async () => {
    const { events, source } = fed()
    draw.mockResolvedValue([CARD, CARD])
    const { lines, done } = reading(turnLines(events, draw))
    await vi.advanceTimersByTimeAsync(0)
    expect(lines).toEqual([{ type: 'waiting' }])

    source.enqueue({ type: 'text', text: 'Here' })
    source.enqueue(TOOL)
    source.enqueue(END)
    await done

    expect(lines).toEqual([
      { type: 'waiting' },
      { type: 'text', text: 'Here' },
      { type: 'card', card: { id: expect.stringMatching(UUID), ...CARD } },
      { type: 'card', card: { id: expect.stringMatching(UUID), ...CARD } },
      { type: 'end', how: 'done' },
    ])
    const ids = lines.flatMap((line) => (line.type === 'card' ? [line.card.id] : []))
    expect(new Set(ids).size).toBe(2)
    expect(draw).toHaveBeenCalledExactlyOnceWith(TOOL)
  })

  it('says nothing of a tool that draws no card', async () => {
    const { events, source } = fed()
    const { lines, done } = reading(turnLines(events, draw))
    source.enqueue({ ...TOOL, toolName: 'getWeekSchedule' })
    source.enqueue(END)
    await done

    expect(lines).toEqual([{ type: 'waiting' }, END])
  })

  it('fills each silence with a line, counted from the last one', async () => {
    const { events, source } = fed()
    const { lines, done } = reading(turnLines(events, draw))
    await vi.advanceTimersByTimeAsync(SILENCE_MS - 1)
    expect(lines).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(lines).toHaveLength(2)
    await vi.advanceTimersByTimeAsync(SILENCE_MS - 1)
    source.enqueue({ type: 'text', text: 'Hi' })
    await vi.advanceTimersByTimeAsync(SILENCE_MS - 1)
    expect(lines.map(({ type }) => type)).toEqual(['waiting', 'waiting', 'text'])
    await vi.advanceTimersByTimeAsync(1)
    source.enqueue(END)
    await done

    expect(lines.map(({ type }) => type)).toEqual(['waiting', 'waiting', 'text', 'waiting', 'end'])
  })

  it.each<[string, (source: ReadableStreamDefaultController<TurnEvent>) => void]>([
    ['errors', (source) => source.error(new Error('Swim with Ann'))],
    ['closes with no end', (source) => source.close()],
    [
      'gives a card that cannot be drawn',
      (source) => {
        draw.mockRejectedValue(new Error('Swim with Ann'))
        source.enqueue(TOOL)
      },
    ],
  ])('ends as failed when the turn %s, and tells nothing of why', async (_, fault) => {
    const { events, source } = fed()
    const { lines, done } = reading(turnLines(events, draw))
    source.enqueue({ type: 'text', text: 'Hi' })
    await vi.advanceTimersByTimeAsync(0)
    fault(source)
    await done

    expect(lines).toEqual([
      { type: 'waiting' },
      { type: 'text', text: 'Hi' },
      { type: 'end', how: 'failed' },
    ])
    expect(JSON.stringify(vi.mocked(logger.error).mock.calls)).not.toContain('Ann')
  })

  it('stops when its reader leaves, with a card half drawn', async () => {
    const { events, source, cancelled } = fed()
    let drawn!: (cards: readonly NewChatCard[]) => void
    draw.mockReturnValue(new Promise((resolve) => (drawn = resolve)))
    const { reader, done } = reading(turnLines(events, draw))
    source.enqueue(TOOL)
    await vi.advanceTimersByTimeAsync(0)
    await reader.cancel()
    drawn([CARD])
    await done
    await vi.advanceTimersByTimeAsync(SILENCE_MS)

    expect(cancelled).toHaveBeenCalledTimes(1)
    expect(logger.error).not.toHaveBeenCalled()
  })
})

it('endLine is a whole stream of one line', () => {
  const line = endLine('done')
  expect(line.endsWith('\n')).toBe(true)
  expect(chatStreamLineSchema.parse(JSON.parse(line))).toEqual({ type: 'end', how: 'done' })
})
