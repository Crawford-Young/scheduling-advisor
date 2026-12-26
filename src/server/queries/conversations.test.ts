import { describe, expect, it, vi, beforeEach } from 'vitest'

const mockMessages = [
  { id: 'msg-1', conversationId: 'conv-1', role: 'user', content: 'Hello', createdAt: new Date() },
  {
    id: 'msg-2',
    conversationId: 'conv-1',
    role: 'assistant',
    content: [{ type: 'text', text: 'Hi there' }],
    createdAt: new Date(),
  },
  {
    id: 'msg-3',
    conversationId: 'conv-1',
    role: 'assistant',
    content: [{ type: 'tool-call', toolCallId: 'tc1', toolName: 'showWeekCalendar', args: {} }],
    createdAt: new Date(),
  },
]

const mockSelect = vi.fn()
const mockFrom = vi.fn()
const mockWhere = vi.fn()
const mockOrderBy = vi.fn()

vi.mock('@/auth', () => ({
  auth: vi.fn().mockResolvedValue({ user: { id: 'user-1' } }),
}))

vi.mock('@/db', () => ({
  db: {
    select: mockSelect,
  },
}))

vi.mock('@/db/schema', () => ({
  messages: {},
}))

vi.mock('drizzle-orm', () => ({
  eq: vi.fn((_col, val) => val),
  desc: vi.fn((col) => col),
  asc: vi.fn((col) => col),
}))

beforeEach(() => {
  mockOrderBy.mockResolvedValue(mockMessages)
  mockWhere.mockReturnValue({ orderBy: mockOrderBy })
  mockFrom.mockReturnValue({ where: mockWhere })
  mockSelect.mockReturnValue({ from: mockFrom })
})

describe('getConversationMessages', () => {
  it('returns messages mapped to id/role/content', async () => {
    const { getConversationMessages } = await import('./conversations')
    const result = await getConversationMessages('conv-1')

    expect(result).toHaveLength(3)
    expect(result[0]).toMatchObject({ id: 'msg-1', role: 'user', content: 'Hello' })
  })

  it('extracts text from array content', async () => {
    const { getConversationMessages } = await import('./conversations')
    const result = await getConversationMessages('conv-1')

    expect(result[1]).toMatchObject({ id: 'msg-2', role: 'assistant', content: 'Hi there' })
  })

  it('returns empty string for non-text-only tool messages', async () => {
    const { getConversationMessages } = await import('./conversations')
    const result = await getConversationMessages('conv-1')

    expect(result[2]).toMatchObject({ id: 'msg-3', role: 'assistant', content: '' })
  })

  it('returns empty string for null or object content', async () => {
    mockOrderBy.mockResolvedValueOnce([
      {
        id: 'msg-null',
        conversationId: 'conv-1',
        role: 'assistant',
        content: null,
        createdAt: new Date(),
      },
      {
        id: 'msg-obj',
        conversationId: 'conv-1',
        role: 'assistant',
        content: { unexpected: true },
        createdAt: new Date(),
      },
    ])
    const { getConversationMessages } = await import('./conversations')
    const result = await getConversationMessages('conv-1')

    expect(result[0]!.content).toBe('')
    expect(result[1]!.content).toBe('')
  })

  // #878: a user row stored since #878 keeps the client's own id for the turn
  // in its own column. The chat replays the turn under that id, so a Retry
  // after a reload resends it and the route finds the stored turn.
  it('replays a user turn under its client message id, other rows under their own', async () => {
    mockOrderBy.mockResolvedValueOnce([
      { id: 'row-1', clientMessageId: 'client-1', role: 'user', content: 'Hello' },
      { id: 'row-2', clientMessageId: null, role: 'assistant', content: 'Hi there' },
      { id: 'row-3', clientMessageId: null, role: 'user', content: 'Older tab' },
    ])
    const { getConversationMessages } = await import('./conversations')
    const result = await getConversationMessages('conv-1')
    expect(result.map(({ id }) => id)).toEqual(['client-1', 'row-2', 'row-3'])
  })

  // #396: rows stored before the Retry dedupe fix hold the same user turn twice
  // in a row; the chat shows it once, under the newest row's id.
  it('shows identical adjacent user rows once, and the same text after a reply twice', async () => {
    mockOrderBy.mockResolvedValueOnce([
      { id: 'row-1', clientMessageId: null, role: 'user', content: 'Plan my week' },
      { id: 'row-2', clientMessageId: null, role: 'user', content: 'Plan my week' },
      { id: 'row-3', clientMessageId: null, role: 'assistant', content: 'Here you go' },
      { id: 'row-4', clientMessageId: null, role: 'user', content: 'Plan my week' },
    ])
    const { getConversationMessages } = await import('./conversations')
    const result = await getConversationMessages('conv-1')
    expect(result.map(({ id, role }) => [id, role])).toEqual([
      ['row-2', 'user'],
      ['row-3', 'assistant'],
      ['row-4', 'user'],
    ])
  })

  // The Retry check compares the newest stored row's id with the resent one,
  // so a doubled unanswered tail must show under that newest row's id.
  it('shows a doubled unanswered tail under the newest row id', async () => {
    mockOrderBy.mockResolvedValueOnce([
      { id: 'row-1', clientMessageId: 'client-old', role: 'user', content: 'Plan my week' },
      { id: 'row-2', clientMessageId: 'client-new', role: 'user', content: 'Plan my week' },
    ])
    const { getConversationMessages } = await import('./conversations')
    const result = await getConversationMessages('conv-1')
    expect(result.map(({ id }) => id)).toEqual(['client-new'])
  })

  it('leaves out the row that ties a walk-through to its session (cybond-specs#5)', async () => {
    mockOrderBy.mockResolvedValueOnce([
      { id: 's1', role: 'session', content: 'an-event-id' },
      { id: 'u1', role: 'user', content: 'Walk me through it' },
    ])
    const { getConversationMessages } = await import('./conversations')
    expect(await getConversationMessages('conv-1')).toEqual([
      { id: 'u1', role: 'user', content: 'Walk me through it' },
    ])
  })

  // #894 ruling: a turn cut by its deadline stores a cut-off marker row; a
  // reload shows it under the question until a Retry answers the question.
  describe('cut-off markers (#894)', () => {
    const row = (id: string, role: string, content: unknown = '') => ({
      id,
      conversationId: 'conv-1',
      role,
      content,
      createdAt: new Date(),
    })

    it('keeps the marker of an unanswered cut turn, as a cut_off row with no text', async () => {
      mockOrderBy.mockResolvedValueOnce([row('u1', 'user', 'Plan my week'), row('c1', 'cut_off')])
      const { getConversationMessages } = await import('./conversations')
      await expect(getConversationMessages('conv-1')).resolves.toEqual([
        { id: 'u1', role: 'user', content: 'Plan my week' },
        { id: 'c1', role: 'cut_off', content: '' },
      ])
    })

    it('keeps a marker followed by a new question', async () => {
      mockOrderBy.mockResolvedValueOnce([
        row('u1', 'user', 'Plan my week'),
        row('c1', 'cut_off'),
        row('u2', 'user', 'Just Monday then'),
      ])
      const { getConversationMessages } = await import('./conversations')
      const result = await getConversationMessages('conv-1')
      expect(result.map(({ id }) => id)).toEqual(['u1', 'c1', 'u2'])
    })

    it('drops a marker its Retry answered, and all but the newest of a turn cut twice', async () => {
      mockOrderBy.mockResolvedValueOnce([
        row('u1', 'user', 'Plan my week'),
        row('c1', 'cut_off'),
        row('a1', 'assistant', 'Here is your plan.'),
        row('u2', 'user', 'And Tuesday?'),
        row('c2', 'cut_off'),
        row('c3', 'cut_off'),
      ])
      const { getConversationMessages } = await import('./conversations')
      const result = await getConversationMessages('conv-1')
      expect(result.map(({ id }) => id)).toEqual(['u1', 'a1', 'u2', 'c3'])
    })
  })
})
