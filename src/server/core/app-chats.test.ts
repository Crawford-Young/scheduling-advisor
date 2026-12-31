// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'

// The chats of the phone app's API (docs/agents/api-v1.md): the shapes it
// answers in and the order it reads in. That each query binds its owner is
// tests/integration/api-v1-chats.pg.test.ts.

const { order, select, insert, returning, onConflictDoNothing, values } = vi.hoisted(() => {
  const returning = vi.fn()
  const onConflictDoNothing = vi.fn(() => ({ returning }))
  const values = vi.fn<(row: Record<string, unknown>) => unknown>(() => ({ onConflictDoNothing }))
  return {
    order: [] as string[],
    select: vi.fn(),
    insert: vi.fn(() => ({ values })),
    returning,
    onConflictDoNothing,
    values,
  }
})
const listUsedConversations = vi.hoisted(() => vi.fn())
const getConversationMessages = vi.hoisted(() => vi.fn())
const readReplyPending = vi.hoisted(() => vi.fn())

vi.mock('@/db', () => ({ db: { select, insert } }))
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), error: vi.fn() } }))
vi.mock('@/lib/report-error', () => ({ reportError: vi.fn(), reportMessage: vi.fn() }))
vi.mock('@/server/queries/conversations', () => ({
  LISTED_CONVERSATIONS: 50,
  listUsedConversations,
  getConversationMessages,
}))
vi.mock('@/server/chat-reply-pending', () => ({ readReplyPending }))

import { conversations } from '@/db/schema'
import { chatSchema, chatsSchema, createChatResponseSchema } from '@/lib/api-v1/contract'
import { confirmedLine, denyLine, proposedLine } from '@/lib/chat/card-signal'
import { createAppChatFor, getAppChatFor, listAppChatsFor } from '@/server/core/app-chats'

const USER = 'user-1'
const CHAT_ID = '5b0c8a53-3f0e-4c57-9a55-0d4f6a1c2b3d'
const UPDATED = new Date('2026-01-05T09:30:00.120Z')
const ROW = { id: CHAT_ID, title: 'Plan the week', updatedAt: UPDATED }
const ITEM = { id: CHAT_ID, title: 'Plan the week', updatedAt: '2026-01-05T09:30:00.120Z' }

function messageId(n: number): string {
  return `00000000-0000-4000-8000-00000000000${n}`
}

function found(rows: readonly unknown[]): void {
  select.mockImplementation(() => ({
    from: () => ({
      where: () => ({
        limit: async () => {
          order.push('chat')
          return rows
        },
      }),
    }),
  }))
}

beforeEach(() => {
  vi.resetAllMocks()
  order.length = 0
  found([{ ...ROW, walk: false }])
  returning.mockResolvedValue([ROW])
  readReplyPending.mockImplementation(async () => {
    order.push('pending')
    return false
  })
  getConversationMessages.mockImplementation(async () => {
    order.push('messages')
    return []
  })
})

describe('listAppChatsFor', () => {
  it('answers the website’s listed chats, in its order', async () => {
    listUsedConversations.mockResolvedValue([ROW, { ...ROW, id: messageId(1), title: null }])

    const answer = await listAppChatsFor(USER)

    expect(answer).toEqual({ data: { chats: [ITEM, { ...ITEM, id: messageId(1), title: null }] } })
    expect(chatsSchema.parse('data' in answer && answer.data)).toBeTruthy()
    expect(listUsedConversations).toHaveBeenCalledExactlyOnceWith(USER)
  })
})

describe('createAppChatFor', () => {
  it('makes an untitled chat of the caller under the app’s id', async () => {
    const answer = await createAppChatFor(USER, { id: CHAT_ID })

    expect(answer).toEqual({ data: { chat: ITEM } })
    expect(createChatResponseSchema.parse('data' in answer && answer.data)).toBeTruthy()
    expect(insert).toHaveBeenCalledWith(conversations)
    expect(values.mock.calls[0]?.[0]).toEqual({
      id: CHAT_ID,
      userId: USER,
      type: 'general',
      title: null,
      expiresAt: expect.any(Date),
    })
    expect(onConflictDoNothing).toHaveBeenCalledWith({ target: conversations.id })
    expect(select).not.toHaveBeenCalled()
  })

  it('answers the same chat to a repeat', async () => {
    returning.mockResolvedValue([])

    expect(await createAppChatFor(USER, { id: CHAT_ID })).toEqual({ data: { chat: ITEM } })
  })

  it('refuses an id that is taken and not a live chat of the caller', async () => {
    returning.mockResolvedValue([])
    found([])

    expect(await createAppChatFor(USER, { id: CHAT_ID })).toEqual({ refusal: 'not_saved' })
  })
})

describe('getAppChatFor', () => {
  it('answers a chat with its messages', async () => {
    getConversationMessages.mockResolvedValue([
      { id: messageId(1), role: 'user', content: 'When can I run?' },
      { id: messageId(2), role: 'assistant', content: '**Monday** at 7.' },
    ])

    const answer = await getAppChatFor(USER, CHAT_ID)

    expect(answer).toEqual({
      data: {
        ...ITEM,
        canSend: true,
        replyPending: false,
        messages: [
          { id: messageId(1), role: 'user', text: 'When can I run?' },
          { id: messageId(2), role: 'assistant', text: '**Monday** at 7.' },
        ],
      },
    })
    expect(chatSchema.parse('data' in answer && answer.data)).toBeTruthy()
    expect(getConversationMessages).toHaveBeenCalledExactlyOnceWith(CHAT_ID)
    expect(readReplyPending).toHaveBeenCalledExactlyOnceWith(USER, CHAT_ID)
  })

  it('shows what the website shows: cards confirmed and declined, no hidden line, no empty reply', async () => {
    getConversationMessages.mockResolvedValue([
      { id: messageId(1), role: 'assistant', content: proposedLine('Run on Monday') },
      { id: messageId(2), role: 'user', content: confirmedLine('Run on Monday') },
      { id: messageId(3), role: 'assistant', content: '' },
      { id: messageId(4), role: 'user', content: denyLine('Swim', 'Too early') },
      { id: messageId(5), role: 'cut_off', content: '' },
    ])

    const answer = await getAppChatFor(USER, CHAT_ID)

    expect('data' in answer && answer.data.messages).toEqual([
      { id: messageId(1), role: 'assistant', text: 'Confirmed: Run on Monday' },
      { id: messageId(4), role: 'user', text: 'Declined: Swim\nReason: Too early' },
      { id: messageId(5), role: 'cut_off', text: 'Cy was cut off.' },
    ])
  })

  it('shows a card whose saved words differ in those, and a declined one as it was proposed', async () => {
    getConversationMessages.mockResolvedValue([
      {
        id: messageId(1),
        role: 'assistant',
        content: proposedLine('Log 5 km for Run on 2027-01-04'),
      },
      {
        id: messageId(2),
        role: 'user',
        content: confirmedLine('Logged 5 km for Run on 2027-01-04'),
      },
      { id: messageId(3), role: 'assistant', content: proposedLine('Swim') },
      { id: messageId(4), role: 'user', content: denyLine('Swim', '') },
    ])

    const answer = await getAppChatFor(USER, CHAT_ID)

    expect('data' in answer && answer.data.messages.map(({ text }) => text)).toEqual([
      'Logged 5 km for Run on 2027-01-04',
      'Proposed: Swim',
    ])
  })

  it('looks an id up in lower case, however it is written', async () => {
    await getAppChatFor(USER, CHAT_ID.toUpperCase())

    expect(readReplyPending).toHaveBeenCalledExactlyOnceWith(USER, CHAT_ID)
  })

  it('lists no line that asks nothing, and a cut-off only with a message to send again', async () => {
    getConversationMessages.mockResolvedValue([
      { id: messageId(1), role: 'user', content: 'When can I run?' },
      { id: messageId(2), role: 'cut_off', content: '' },
      { id: messageId(3), role: 'user', content: denyLine('Swim', '') },
      { id: messageId(4), role: 'cut_off', content: '' },
      { id: messageId(5), role: 'assistant', content: 'On Monday.' },
      { id: messageId(6), role: 'user', content: '[CONFIRM] Run' },
      { id: messageId(7), role: 'cut_off', content: '' },
      { id: messageId(8), role: 'user', content: '[DENY]' },
      { id: messageId(9), role: 'cut_off', content: '' },
    ])

    const answer = await getAppChatFor(USER, CHAT_ID)

    expect('data' in answer && answer.data.messages.map(({ id }) => id)).toEqual(
      [1, 2, 4, 5].map(messageId),
    )
  })

  it('cannot be sent to when it is the walk-through of a session', async () => {
    found([{ ...ROW, walk: true }])

    expect(await getAppChatFor(USER, CHAT_ID)).toMatchObject({ data: { canSend: false } })
  })

  it('reads the messages after it asked whether a reply is pending', async () => {
    readReplyPending.mockImplementation(async () => {
      await Promise.resolve()
      order.push('pending')
      return true
    })

    expect(await getAppChatFor(USER, CHAT_ID)).toMatchObject({ data: { replyPending: true } })
    expect(order.at(-1)).toBe('messages')
  })

  it.each([
    ['a chat that is not there', CHAT_ID],
    ['a malformed id', 'not-an-id'],
  ])('answers not found for %s, and reads no message', async (_, id) => {
    found([])

    expect(await getAppChatFor(USER, id)).toEqual({ error: 'Not found' })
    expect(getConversationMessages).not.toHaveBeenCalled()
  })

  it('never puts a malformed id in a query', async () => {
    await getAppChatFor(USER, 'not-an-id')

    expect(select).not.toHaveBeenCalled()
    expect(readReplyPending).not.toHaveBeenCalled()
  })
})
