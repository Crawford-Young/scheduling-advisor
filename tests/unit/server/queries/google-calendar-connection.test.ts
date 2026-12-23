import { describe, it, expect, vi, beforeEach } from 'vitest'

const mockGetConnection = vi.hoisted(() => vi.fn())
vi.mock('@/server/connections/store', () => ({ getConnection: mockGetConnection }))

import {
  getCalendarConnection,
  hasGoogleImportScopes,
} from '@/server/queries/google-calendar-connection'

const OWNED = 'https://www.googleapis.com/auth/calendar.events.owned'
const EVENTS = 'https://www.googleapis.com/auth/calendar.events'
const FREEBUSY = 'https://www.googleapis.com/auth/calendar.freebusy'
const FULL_SCOPE = `openid email profile ${OWNED}`
const EVENTS_READ = 'https://www.googleapis.com/auth/calendar.events.readonly'
const LIST_READ = 'https://www.googleapis.com/auth/calendar.calendarlist.readonly'
const IMPORT_SCOPE = `${FULL_SCOPE} ${EVENTS_READ} ${LIST_READ}`

describe('getCalendarConnection', () => {
  beforeEach(() => vi.clearAllMocks())

  it.each([
    ['connected', 'the owned-events scope', 'active', FULL_SCOPE],
    [
      'connected',
      'a merged grant listing both old and new scopes',
      'active',
      `openid email profile ${EVENTS} ${FREEBUSY} ${OWNED}`,
    ],
    [
      'not_connected',
      'only the old calendar.events scope',
      'active',
      `openid email profile ${EVENTS} ${FREEBUSY}`,
    ],
    ['reconnect_needed', 'a grant that stopped working', 'reconnect_needed', FULL_SCOPE],
  ])('%s for %s', async (expected, _case, status, scopes) => {
    mockGetConnection.mockResolvedValue({ status, scopes })
    expect(await getCalendarConnection('u1')).toBe(expected)
    expect(mockGetConnection).toHaveBeenCalledWith('u1', 'google')
  })
  it('not_connected with no connection', async () => {
    mockGetConnection.mockResolvedValue(null)
    expect(await getCalendarConnection('u1')).toBe('not_connected')
  })
})

describe('hasGoogleImportScopes', () => {
  beforeEach(() => vi.clearAllMocks())

  it.each([
    [true, 'both import read scopes', { status: 'active', scopes: IMPORT_SCOPE }],
    [false, 'one import scope', { status: 'active', scopes: `${FULL_SCOPE} ${EVENTS_READ}` }],
    [false, 'the insert-only grant', { status: 'active', scopes: FULL_SCOPE }],
    [false, 'a grant that stopped working', { status: 'reconnect_needed', scopes: IMPORT_SCOPE }],
    [false, 'no connection', null],
  ])('%s for %s', async (expected, _case, connection) => {
    mockGetConnection.mockResolvedValue(connection)
    expect(await hasGoogleImportScopes('u1')).toBe(expected)
  })
})
