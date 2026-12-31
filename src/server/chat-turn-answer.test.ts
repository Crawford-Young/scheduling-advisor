// @vitest-environment node
import { convertArrayToReadableStream } from 'ai/test'
import { expect, it, vi } from 'vitest'

// A stream of a turn that errors instead of closing. How each last part ends a
// turn is tests/unit/server/chat-turn.test.ts.

vi.mock('@/db', () => ({ db: {} }))
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), error: vi.fn() } }))

import { logger } from '@/lib/logger'
import { readTurnEvents, type TurnEvent } from '@/server/chat-turn-answer'
import type { RunningTurn, StreamPart } from '@/server/chat-turn-run'

const HI = { type: 'text-delta', id: 't', text: 'Hi' } as StreamPart
const FINISH = { type: 'finish', finishReason: 'stop' } as StreamPart

/** A turn whose stream gives `parts`, then errors. */
function erring(parts: readonly StreamPart[], endedOrWaitOver = vi.fn(async () => undefined)) {
  const left = [...parts]
  const turn: RunningTurn = {
    read: () =>
      new ReadableStream<StreamPart>({
        pull(controller) {
          const part = left.shift()
          if (part === undefined) controller.error(new Error('Swim with Ann'))
          else controller.enqueue(part)
        },
      }),
    endedOrWaitOver,
  }
  return { turn, endedOrWaitOver }
}

async function eventsOf(turn: RunningTurn): Promise<TurnEvent[]> {
  const events: TurnEvent[] = []
  for await (const event of readTurnEvents(turn) as unknown as AsyncIterable<TurnEvent>) {
    events.push(event)
  }
  return events
}

it('a stream that errors ends as failed, once the turn has freed its lock', async () => {
  const { turn, endedOrWaitOver } = erring([HI])

  expect(await eventsOf(turn)).toEqual([
    { type: 'text', text: 'Hi' },
    { type: 'end', how: 'failed' },
  ])
  expect(endedOrWaitOver).toHaveBeenCalledTimes(1)
  // Its cause is logged by name alone.
  expect(logger.error).toHaveBeenCalledTimes(1)
  expect(JSON.stringify(vi.mocked(logger.error).mock.calls)).not.toContain('Swim')
})

it('an error after the end adds no second one', async () => {
  const { turn } = erring([HI, FINISH])

  expect((await eventsOf(turn)).slice(1)).toEqual([{ type: 'end', how: 'done' }])
})

it('tells the end only after the turn has ended', async () => {
  let free!: () => void
  const wait = vi.fn(() => new Promise<undefined>((resolve) => (free = () => resolve(undefined))))
  const turn: RunningTurn = {
    read: () => convertArrayToReadableStream([HI, FINISH]),
    endedOrWaitOver: wait,
  }
  const reader = readTurnEvents(turn).getReader()
  await reader.read()
  let told = false
  const end = reader.read().then((next) => {
    told = true
    return next.value
  })
  await vi.waitFor(() => expect(wait).toHaveBeenCalled())
  expect(told).toBe(false)
  free()
  expect(await end).toEqual({ type: 'end', how: 'done' })
  expect((await reader.read()).done).toBe(true)
})

// A caller of its own (the phone API) has no line for a capped reply yet.
it('a reply the output cap cut with nothing to show ends as failed', async () => {
  const capped = { type: 'finish', finishReason: 'length' } as StreamPart
  const turn: RunningTurn = {
    read: () => convertArrayToReadableStream([capped]),
    endedOrWaitOver: async () => undefined,
  }

  expect(await eventsOf(turn)).toEqual([{ type: 'end', how: 'failed' }])
})
