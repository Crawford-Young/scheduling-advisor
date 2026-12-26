import { describe, expect, it, vi } from 'vitest'

const graph = vi.hoisted(() => ({
  confirmOutlookEvents: vi.fn(),
  getOutlookEvent: vi.fn(),
  listOutlookCalendars: vi.fn(),
  listOutlookEvents: vi.fn(),
  listOutlookEventsByUid: vi.fn(),
  listOutlookInstances: vi.fn(),
}))
vi.mock('@/server/outlook/graph', () => graph)

import { outlookReader } from './reader'

const NOW = new Date('2027-03-10T12:00:00.000Z')
const STORED = 'outlook:cal='
const ITEMS = [{ id: 'one=' }]
const token = vi.fn(async () => 'live')
const reader = outlookReader(token)

describe('outlookReader', () => {
  it('lists calendars under the ids they are stored with', async () => {
    graph.listOutlookCalendars.mockResolvedValue([{ id: 'cal=', summary: 'Work' }])
    await expect(reader.listCalendars()).resolves.toEqual([{ id: STORED, summary: 'Work' }])
    expect(graph.listOutlookCalendars).toHaveBeenCalledExactlyOnceWith('live')
  })

  it('reads in full whatever token it is given, and hands none back', async () => {
    graph.listOutlookEvents.mockResolvedValue(ITEMS)
    const args = { calendarId: STORED, syncToken: 'ignored', now: NOW }
    await expect(reader.listEvents(args)).resolves.toEqual({
      kind: 'events',
      events: ITEMS,
      nextSyncToken: null,
    })
    expect(graph.listOutlookEvents).toHaveBeenCalledExactlyOnceWith('live', {
      calendarId: 'cal=',
      now: NOW,
    })
  })

  it.each([
    ['listEventsByUid', graph.listOutlookEventsByUid, { iCalUID: 'uid' }],
    ['getEvent', graph.getOutlookEvent, { eventId: 'one=' }],
    ['listInstances', graph.listOutlookInstances, { eventId: 'one=', timeMin: NOW, timeMax: NOW }],
    ['confirmAbsent', graph.confirmOutlookEvents, { now: NOW, held: [{ id: 'one=', etag: 'e' }] }],
  ] as const)('%s asks Graph with the calendar’s own id', async (method, read, args) => {
    read.mockResolvedValue(ITEMS)
    await expect(
      (reader[method] as (args: object) => Promise<unknown>)({ calendarId: STORED, ...args }),
    ).resolves.toBe(ITEMS)
    expect(read).toHaveBeenCalledExactlyOnceWith('live', { calendarId: 'cal=', ...args })
  })

  it('asks for a token on every read', async () => {
    token.mockClear()
    await reader.listCalendars()
    await reader.listCalendars()
    expect(token).toHaveBeenCalledTimes(2)
  })
})
