/** The calls for the chats with Cy. */
import type { z } from 'zod'

import type { CySource, ReplyLine, StreamEnd } from '@/data/cy-source'
import type { ApiResult } from '@/data/source'

import {
  chatSchema,
  chatsSchema,
  chatStreamLineSchema,
  confirmCardsResponseSchema,
  createChatResponseSchema,
} from './chat-contract'
import { failureOf, type Call } from './client'
import { SILENCE_MS, type Lines } from './json-lines'
import { parseJson, type Answer } from './transport'

export interface ChatClientOptions {
  readonly request: <S extends z.ZodType>(
    build: () => Call,
    reader: S,
  ) => Promise<ApiResult<z.output<S>>>
  /** Null when signed out. */
  readonly open: (call: Call) => Promise<Lines | Answer | null>
}

export function createChatClient({ request, open }: ChatClientOptions): CySource {
  const chatPath = (chatId: string): string => `/chats/${encodeURIComponent(chatId)}`

  async function stream(
    call: Call,
    onLine: (line: ReplyLine) => void,
  ): Promise<ApiResult<StreamEnd>> {
    let answer: Lines | Answer | null
    try {
      answer = await open(call)
    } catch {
      return { ok: false, error: { kind: 'offline' } }
    }
    if (answer === null) return { ok: false, error: { kind: 'unauthorized' } }
    if (!('read' in answer)) return { ok: false, error: failureOf(answer) }

    let end: StreamEnd = 'lost'
    try {
      await answer.read((text) => {
        const line = chatStreamLineSchema.safeParse(parseJson(text)).data
        if (line === undefined) return false
        if (line.type === 'end') {
          end = line.how
          return true
        }
        onLine(line)
        return false
      })
    } catch {
      // The connection is gone, and with it the end.
    }
    return { ok: true, data: end }
  }

  return {
    getChats: () => request(() => ({ method: 'GET', path: '/chats' }), chatsSchema),
    createChat: (id) =>
      request(
        () => ({ method: 'POST', path: '/chats', body: JSON.stringify({ id }) }),
        createChatResponseSchema,
      ),
    getChat: (chatId) => request(() => ({ method: 'GET', path: chatPath(chatId) }), chatSchema),
    sendMessage: (chatId, message, onLine) =>
      stream(
        { method: 'POST', path: `${chatPath(chatId)}/messages`, body: JSON.stringify(message) },
        onLine,
      ),
    confirmCard: async (chatId, card) => {
      const answer = await request(
        () => ({
          method: 'POST',
          path: `${chatPath(chatId)}/cards/confirm`,
          body: JSON.stringify({ cards: [card] }),
          timeoutMs: SILENCE_MS,
        }),
        confirmCardsResponseSchema,
      )
      if (!answer.ok) return answer
      const result = answer.data.results.find(({ id }) => id === card.id)
      return { ok: true, data: result?.outcome ?? 'failed' }
    },
    declineCard: (chatId, decline) =>
      stream(
        {
          method: 'POST',
          path: `${chatPath(chatId)}/cards/decline`,
          body: JSON.stringify(decline),
        },
        () => undefined,
      ),
  }
}
