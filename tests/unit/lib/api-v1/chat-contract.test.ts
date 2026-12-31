import { describe, expect, it } from 'vitest'
import {
  API_ROUTES,
  chatPathIdSchema,
  chatCardSchema,
  chatStreamLineSchema,
  confirmChatCardsRequestSchema,
  declineChatCardRequestSchema,
  sendChatMessageRequestSchema,
} from '@/lib/api-v1/contract'

const ID = '7b0f4a52-3c1d-4a8e-9f60-2d5e8c7a1b34'
const OTHER_ID = '1c9e6d2f-8a47-4b35-a0c1-6f3d9b8e7542'

const change = (id: string) => ({ id, kind: 'change_event', proposal: {} })
const add = (id: string) => ({ id, kind: 'add_event', proposal: {} })

describe('a message to Cy', () => {
  const accepted = (text: string): boolean =>
    sendChatMessageRequestSchema.safeParse({ id: ID, text }).success

  it('takes what a person types', () => {
    expect(accepted('Move my run to Friday')).toBe(true)
    expect(accepted('What does [CONFIRM] mean?')).toBe(true)
  })

  it.each(['[CONFIRM] Run', '[CONFIRMED] Run', '[DENY]', '[DENY] Run: too early'])(
    'refuses the line of a card: %s',
    (text) => {
      expect(accepted(text)).toBe(false)
    },
  )

  it.each(['', '  \n', 'a\u0000b'])('refuses blank or unstorable text: %j', (text) => {
    expect(accepted(text)).toBe(false)
  })

  it('refuses a field it does not know', () => {
    const body = { id: ID, text: 'Hello', userId: OTHER_ID }
    expect(sendChatMessageRequestSchema.safeParse(body).success).toBe(false)
  })
})

describe('a card', () => {
  const card = {
    id: ID,
    kind: 'change_event',
    action: 'move',
    title: 'Evening run',
    before: ['Today, 5:30 PM'],
    lines: ['To Wednesday, 4:30 PM'],
    notes: [],
    proposal: {},
  }

  it('says what it does, how it is now and how it would be', () => {
    expect(chatCardSchema.parse(card)).toEqual(card)
    for (const action of ['add', 'change', 'move', 'delete', 'create', 'log', null]) {
      expect(chatCardSchema.safeParse({ ...card, action }).success).toBe(true)
    }
  })

  it.each(['action', 'before', 'lines'])('always has %s', (field) => {
    const without = Object.fromEntries(Object.entries(card).filter(([key]) => key !== field))
    expect(chatCardSchema.safeParse(without).success).toBe(false)
  })
})

describe('confirming cards', () => {
  const accepted = (cards: readonly unknown[]): boolean =>
    confirmChatCardsRequestSchema.safeParse({ cards }).success

  it('takes one card, or several changes', () => {
    expect(accepted([add(ID)])).toBe(true)
    expect(accepted([change(ID), change(OTHER_ID)])).toBe(true)
  })

  it('refuses none, one twice, and several of which one is no change', () => {
    expect(accepted([])).toBe(false)
    expect(accepted([change(ID), change(ID)])).toBe(false)
    expect(accepted([change(ID), add(OTHER_ID)])).toBe(false)
  })

  it('never takes a card the app can only show', () => {
    const card = { id: ID, kind: 'other', proposal: {} }
    expect(accepted([card])).toBe(false)
    expect(declineChatCardRequestSchema.safeParse({ card }).success).toBe(false)
  })
})

describe('an id the app made', () => {
  const SENT = ID.toUpperCase()

  it('is read in lower case, as the database answers it', () => {
    expect(chatPathIdSchema.parse(SENT)).toBe(ID)
    expect(confirmChatCardsRequestSchema.parse({ cards: [add(SENT)] }).cards[0]?.id).toBe(ID)
    expect(declineChatCardRequestSchema.parse({ card: add(SENT) }).card.id).toBe(ID)
  })

  it('is one card in either case', () => {
    const cards = [change(ID), change(SENT)]
    expect(confirmChatCardsRequestSchema.safeParse({ cards }).success).toBe(false)
  })
})

describe('the stream', () => {
  it('is the answer of the two routes that run a turn, and of no other', () => {
    const streamed = Object.entries(API_ROUTES).filter(([, route]) => 'stream' in route)
    expect(streamed.map(([name]) => name)).toEqual(['sendChatMessage', 'declineChatCard'])
    for (const [, route] of streamed) expect(route.response).toBe(chatStreamLineSchema)
  })
})
