import { describe, it, expect, vi, beforeEach } from 'vitest'

const mockFindFirst = vi.hoisted(() => vi.fn())
vi.mock('@/db', () => ({ db: { query: { accounts: { findFirst: mockFindFirst } } } }))

import { getCalendarConnection } from '@/server/queries/google-calendar-connection'

const OWNED = 'https://www.googleapis.com/auth/calendar.events.owned'
const EVENTS = 'https://www.googleapis.com/auth/calendar.events'
const FREEBUSY = 'https://www.googleapis.com/auth/calendar.freebusy'
const FULL_SCOPE = `openid email profile ${OWNED}`

describe('getCalendarConnection', () => {
  beforeEach(() => vi.clearAllMocks())

  it('connected when refresh token + the owned-events scope present', async () => {
    mockFindFirst.mockResolvedValue({ refresh_token: 'v1:x', scope: FULL_SCOPE })
    expect(await getCalendarConnection('u1')).toBe('connected')
  })
  it('connected after a reconnect whose merged grant lists both old and new scopes', async () => {
    mockFindFirst.mockResolvedValue({
      refresh_token: 'v1:x',
      scope: `openid email profile ${EVENTS} ${FREEBUSY} ${OWNED}`,
    })
    expect(await getCalendarConnection('u1')).toBe('connected')
  })
  it('not_connected for a grant holding only the old calendar.events scope', async () => {
    mockFindFirst.mockResolvedValue({
      refresh_token: 'v1:x',
      scope: `openid email profile ${EVENTS} ${FREEBUSY}`,
    })
    expect(await getCalendarConnection('u1')).toBe('not_connected')
  })
  it('not_connected when refresh token missing', async () => {
    mockFindFirst.mockResolvedValue({ refresh_token: null, scope: FULL_SCOPE })
    expect(await getCalendarConnection('u1')).toBe('not_connected')
  })
  it('not_connected when a calendar scope missing', async () => {
    mockFindFirst.mockResolvedValue({ refresh_token: 'v1:x', scope: 'openid email profile' })
    expect(await getCalendarConnection('u1')).toBe('not_connected')
  })
  it('not_connected when no google account row', async () => {
    mockFindFirst.mockResolvedValue(undefined)
    expect(await getCalendarConnection('u1')).toBe('not_connected')
  })
})
