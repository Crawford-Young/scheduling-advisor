import { describe, it, expect, vi, beforeEach } from 'vitest'

const limitMock = vi.hoisted(() => vi.fn())
const orderByMock = vi.hoisted(() => vi.fn(() => ({ limit: limitMock })))
const whereMock = vi.hoisted(() => vi.fn(() => ({ orderBy: orderByMock })))
const fromMock = vi.hoisted(() => vi.fn(() => ({ where: whereMock })))
const selectMock = vi.hoisted(() => vi.fn(() => ({ from: fromMock })))
const authMock = vi.hoisted(() => vi.fn())

vi.mock('@/db', () => ({ db: { select: selectMock } }))
vi.mock('@/auth', () => ({ auth: () => authMock() }))

import { listRecentConversations } from '@/server/queries/conversations'

const ROW = { id: 'c1', type: 'general' as const, title: 'Planning' }

describe('listRecentConversations', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    authMock.mockResolvedValue({ user: { id: 'user-1' } })
    limitMock.mockResolvedValue([ROW])
  })

  it('returns the rows the query yields, capped at the limit asked for', async () => {
    await expect(listRecentConversations(5)).resolves.toEqual([ROW])
    expect(limitMock).toHaveBeenCalledWith(5)
    expect(orderByMock).toHaveBeenCalledTimes(1)
  })

  it('selects only the fields the list shows, never message content', async () => {
    await listRecentConversations(3)
    const [fields] = selectMock.mock.calls[0] as unknown as [Record<string, unknown>]
    expect(Object.keys(fields).sort()).toEqual(['id', 'title', 'type'])
  })

  it('refuses a caller with no session', async () => {
    authMock.mockResolvedValue(null)
    await expect(listRecentConversations(5)).rejects.toThrow('Unauthorized')
    expect(selectMock).not.toHaveBeenCalled()
  })
})
