import { beforeEach, describe, expect, it, vi } from 'vitest'
import { readerFor } from '@/server/google-import/reader'
import * as google from '@/server/services/impl/google-calendar-read'

const outlook = vi.hoisted(() => ({ outlookAccess: vi.fn(), outlookReader: vi.fn() }))
vi.mock('@/server/outlook/access', () => ({ outlookAccess: outlook.outlookAccess }))
vi.mock('@/server/outlook/reader', () => ({ outlookReader: outlook.outlookReader }))
vi.mock('@/server/services/impl/google-calendar-read', () => ({
  listGoogleCalendars: vi.fn(),
  listGoogleEvents: vi.fn(),
  listGoogleEventsByUid: vi.fn(),
  getGoogleEvent: vi.fn(),
  listGoogleInstances: vi.fn(),
}))

const USER = 'user-1'
const CAL = 'crawford@example.com'
const NOW = new Date('2026-01-05T12:00:00Z')

beforeEach(() => vi.clearAllMocks())

describe('readerFor google (cybond-specs#62)', () => {
  const reader = readerFor(USER, 'google')

  it('reads nothing until it is asked', () => {
    for (const read of Object.values(google)) {
      if (vi.isMockFunction(read)) expect(read).not.toHaveBeenCalled()
    }
  })

  it('lists the person’s calendars', async () => {
    vi.mocked(google.listGoogleCalendars).mockResolvedValue([{ id: CAL }])

    expect(await reader.listCalendars()).toEqual([{ id: CAL }])
    expect(google.listGoogleCalendars).toHaveBeenCalledExactlyOnceWith(USER)
  })

  it.each([
    ['listEvents', 'listGoogleEvents', { calendarId: CAL, syncToken: null, now: NOW }],
    ['listEventsByUid', 'listGoogleEventsByUid', { calendarId: CAL, iCalUID: 'uid@google.com' }],
    ['getEvent', 'getGoogleEvent', { calendarId: CAL, eventId: 'e1' }],
    [
      'listInstances',
      'listGoogleInstances',
      { calendarId: CAL, eventId: 'e1', timeMin: NOW, timeMax: NOW },
    ],
  ] as const)('%s asks Google for the person', async (method, read, args) => {
    const answer = { answered: method }
    vi.mocked(google[read]).mockResolvedValue(answer as never)

    expect(await reader[method](args as never)).toBe(answer)
    expect(google[read]).toHaveBeenCalledExactlyOnceWith(USER, args)
  })
})

describe('readerFor google', () => {
  it('has nothing to confirm: Google’s full list holds every live item', () => {
    expect(readerFor(USER, 'google').confirmAbsent).toBeNull()
  })
})

describe('readerFor outlook (cybond-specs#62)', () => {
  it('reads with that person’s own token', () => {
    const access = vi.fn()
    const reader = { listCalendars: vi.fn() }
    outlook.outlookAccess.mockReturnValue(access)
    outlook.outlookReader.mockReturnValue(reader)
    expect(readerFor(USER, 'outlook')).toBe(reader)
    expect(outlook.outlookAccess).toHaveBeenCalledExactlyOnceWith(USER)
    expect(outlook.outlookReader).toHaveBeenCalledExactlyOnceWith(access)
    expect(access).not.toHaveBeenCalled()
  })
})
