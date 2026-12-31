/** For tests only: stand-ins for the chats with Cy. */
import type { CardOutcome, Chat, ChatCard, ChatMessage } from '@/pure/chat-types'

import type { CySource, ReplyLine, SendMessageRequest, StreamEnd } from './cy-source'
import type { ApiFailure, ApiResult } from './source'

const offline = (): Promise<{ readonly ok: false; readonly error: { kind: 'offline' } }> =>
  Promise.resolve({ ok: false, error: { kind: 'offline' } })

/** For a source whose screens never ask for Cy. */
export const noCy: CySource = {
  getChats: offline,
  createChat: offline,
  getChat: offline,
  sendMessage: offline,
  confirmCard: offline,
  declineCard: offline,
}

/** A message on its way, answered line by line by the test. */
export interface Asked {
  readonly chatId: string
  readonly request: SendMessageRequest
  readonly say: (line: ReplyLine) => void
  readonly end: (how: StreamEnd) => void
  readonly refuse: (failure: ApiFailure) => void
}

export interface FakeCy {
  readonly source: { readonly [Call in keyof CySource]: jest.MockedFunction<CySource[Call]> }
  readonly chats: Map<string, Chat>
  /** Every message that reached Cy, the oldest first. */
  readonly asked: Asked[]
  /** What calls come to instead, until it is taken out again. */
  readonly fails: Partial<Record<keyof CySource, ApiFailure>>
  /** What cards come to. */
  readonly cards: { confirm: CardOutcome; decline: StreamEnd }
}

/** The messages of a chat, as "me: …", "cy: …" or "cut off". */
export function said(...lines: readonly string[]): readonly ChatMessage[] {
  return lines.map((line, at) => {
    const [who, text = ''] = line.split(/: (.*)/s)
    const role = who === 'me' ? 'user' : who === 'cy' ? 'assistant' : 'cut_off'
    return { id: `m${at + 1}`, role, text }
  })
}

export const chatOf = (id: string, over: Partial<Chat> = {}): Chat => ({
  id,
  title: `Chat ${id}`,
  updatedAt: '2027-01-05T09:00:00.000Z',
  canSend: true,
  replyPending: false,
  messages: [],
  ...over,
})

export const MOVE_CARD: ChatCard = {
  id: 'k1',
  kind: 'change_event',
  action: 'move',
  title: 'Grocery run',
  before: ['Friday, 5:00 PM'],
  lines: ['To Saturday, 5:00 PM'],
  notes: [],
  proposal: { move: 'groceries' },
}

/** Cy's side: holds chats, and answers only when the test says so. */
export function createFakeCy(...held: readonly Chat[]): FakeCy {
  const chats = new Map(held.map((chat) => [chat.id, chat]))
  const asked: Asked[] = []
  const fails: FakeCy['fails'] = {}
  const cards: FakeCy['cards'] = { confirm: 'done', decline: 'done' }

  const answer = <T>(call: keyof CySource, data: () => T | undefined): Promise<ApiResult<T>> => {
    const error = fails[call]
    if (error !== undefined) return Promise.resolve({ ok: false, error })
    const found = data()
    return Promise.resolve(
      found === undefined
        ? { ok: false, error: { kind: 'refused', status: 404, code: 'not_found' } }
        : { ok: true, data: found },
    )
  }
  const newestFirst = (): readonly Chat[] =>
    [...chats.values()]
      .filter(({ messages }) => messages.length > 0)
      .sort((one, other) => other.updatedAt.localeCompare(one.updatedAt))

  return {
    chats,
    asked,
    fails,
    cards,
    source: {
      getChats: jest.fn(() => answer('getChats', () => ({ chats: newestFirst() }))),
      createChat: jest.fn((id) =>
        answer('createChat', () => {
          const chat = chats.get(id) ?? chatOf(id, { title: null })
          chats.set(id, chat)
          return { chat }
        }),
      ),
      getChat: jest.fn((id) => answer('getChat', () => chats.get(id))),
      sendMessage: jest.fn((chatId, request, onLine) => {
        const error = fails.sendMessage
        if (error !== undefined) return Promise.resolve({ ok: false, error })
        return new Promise((resolve) => {
          asked.push({
            chatId,
            request,
            say: onLine,
            end: (how) => resolve({ ok: true, data: how }),
            refuse: (failure) => resolve({ ok: false, error: failure }),
          })
        })
      }),
      confirmCard: jest.fn<
        ReturnType<CySource['confirmCard']>,
        Parameters<CySource['confirmCard']>
      >(() => answer('confirmCard', () => cards.confirm)),
      declineCard: jest.fn<
        ReturnType<CySource['declineCard']>,
        Parameters<CySource['declineCard']>
      >(() => answer('declineCard', () => cards.decline)),
    },
  }
}
