import { randomUUID } from 'node:crypto'
import { CHAT_WAITING_SECONDS, type ApiChatStreamLine } from '@/lib/api-v1/contract'
import { unwrapQueryError } from '@/lib/db-errors'
import { errorName } from '@/lib/log-error'
import { logger } from '@/lib/logger'
import type { NewChatCard } from '@/server/api-v1/chat-cards'
import type { TurnEnd, TurnEvent } from '@/server/chat-turn-answer'

// A turn of Cy as the lines the app reads (docs/agents/api-v1.md, "Chats"). A
// tool is told only by the cards it draws: no name, id or input of one is sent.

const MS_PER_SECOND = 1_000

/** The cards a tool of the turn draws, none for most. */
export type DrawCards = (
  tool: Extract<TurnEvent, { readonly type: 'tool' }>,
) => Promise<readonly NewChatCard[]>

function lineOf(line: ApiChatStreamLine): string {
  return `${JSON.stringify(line)}\n`
}

/** The whole answer of a turn that ran without Cy. */
export function endLine(how: TurnEnd): string {
  return lineOf({ type: 'end', how })
}

/** Sends what the turn does; how it ended. An error ends it as failed, logged by name alone. */
async function relay(
  events: ReadableStreamDefaultReader<TurnEvent>,
  draw: DrawCards,
  send: (line: ApiChatStreamLine) => void,
): Promise<TurnEnd> {
  try {
    for (let next = await events.read(); !next.done; next = await events.read()) {
      const event = next.value
      if (event.type === 'end') return event.how
      if (event.type === 'text') send(event)
      else {
        for (const card of await draw(event)) {
          send({ type: 'card', card: { id: randomUUID(), ...card } })
        }
      }
    }
  } catch (error) {
    logger.error(
      { errorName: errorName(unwrapQueryError(error)) },
      'Failed to stream a chat turn to the app',
    )
  }
  return 'failed'
}

/**
 * The lines of a running turn: `waiting` at once and after every silence, then
 * one `end`, the last. A reader that leaves ends the lines, never the turn.
 */
export function turnLines(
  turn: ReadableStream<TurnEvent>,
  draw: DrawCards,
): ReadableStream<Uint8Array> {
  const events = turn.getReader()
  const encoder = new TextEncoder()
  let silence: ReturnType<typeof setTimeout> | undefined
  let isOpen = true
  return new ReadableStream<Uint8Array>({
    start(controller) {
      const send = (line: ApiChatStreamLine): void => {
        if (!isOpen) return
        clearTimeout(silence)
        controller.enqueue(encoder.encode(lineOf(line)))
        silence = setTimeout(() => send({ type: 'waiting' }), CHAT_WAITING_SECONDS * MS_PER_SECOND)
      }
      send({ type: 'waiting' })
      void relay(events, draw, send).then((how) => {
        send({ type: 'end', how })
        clearTimeout(silence)
        if (isOpen) controller.close()
      })
    },
    cancel() {
      isOpen = false
      clearTimeout(silence)
      return events.cancel()
    },
  })
}
