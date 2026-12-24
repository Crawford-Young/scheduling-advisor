import { beforeEach, describe, expect, it, vi } from 'vitest'
import calendarListPage1 from '../../../../tests/fixtures/google/calendar-list.page-1.json'
import calendarListPage2 from '../../../../tests/fixtures/google/calendar-list.page-2.json'
import firstSyncPage1 from '../../../../tests/fixtures/google/events.first-sync.page-1.json'
import firstSyncPage2 from '../../../../tests/fixtures/google/events.first-sync.page-2.json'
import incremental from '../../../../tests/fixtures/google/events.incremental.json'
import syncTokenExpired from '../../../../tests/fixtures/google/events.sync-token-expired.json'

vi.mock('@/env', () => ({ env: { TOKEN_ENC_KEY: Buffer.alloc(32, 7).toString('base64') } }))
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn() } }))

const mockEventsList = vi.hoisted(() => vi.fn())
const mockCalendarListList = vi.hoisted(() => vi.fn())
const mockEventsInstances = vi.hoisted(() => vi.fn())
const mockEventsGet = vi.hoisted(() => vi.fn())

vi.mock('googleapis', () => {
  function MockOAuth2() {}
  MockOAuth2.prototype.setCredentials = function () {}
  MockOAuth2.prototype.on = function () {}
  return {
    google: {
      auth: { OAuth2: MockOAuth2 },
      calendar: vi.fn().mockReturnValue({
        events: { list: mockEventsList, instances: mockEventsInstances, get: mockEventsGet },
        calendarList: { list: mockCalendarListList },
      }),
    },
  }
})

const mockFindFirst = vi.hoisted(() => vi.fn())
const mockUpdate = vi.hoisted(() => vi.fn())
const mockSet = vi.hoisted(() => vi.fn())
const mockWhere = vi.hoisted(() => vi.fn())
vi.mock('@/db', () => ({
  db: {
    query: { accounts: { findFirst: mockFindFirst } },
    update: mockUpdate,
  },
}))

import {
  CALENDAR_LIST_FIELDS,
  EVENTS_LIST_FIELDS,
  EVENT_FIELDS,
  EVENTS_PAGE_SIZE,
  MAX_LIST_PAGES,
  getGoogleEvent,
  listGoogleCalendars,
  listGoogleEvents,
  listGoogleEventsByUid,
  listGoogleInstances,
} from '@/server/services/impl/google-calendar-read'
import { CalendarNotConnectedError, GoogleTokenRefreshError } from '@/server/services/errors'
import { FIRST_SYNC_PAST_DAYS } from '@/lib/google-import'
import { googleErrorFields } from '@/lib/google-error'
import { encryptToken } from '@/lib/token-crypto'
import { logger } from '@/lib/logger'

const OWNED = 'https://www.googleapis.com/auth/calendar.events.owned'
const EVENTS_READ = 'https://www.googleapis.com/auth/calendar.events.readonly'
const LIST_READ = 'https://www.googleapis.com/auth/calendar.calendarlist.readonly'
const IMPORT_SCOPE = `openid email profile ${OWNED} ${EVENTS_READ} ${LIST_READ}`
const MS_PER_DAY = 86_400_000

const userId = 'user-1'
const calendarId = 'person@example.com'
const now = new Date('2027-01-04T12:00:00Z')

function gaxiosError(status: number, data: unknown): Error {
  return Object.assign(new Error(`Request failed with status code ${status}`), {
    status,
    response: { status, data },
  })
}

describe('google-calendar-read', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockFindFirst.mockResolvedValue({
      access_token: encryptToken('at'),
      refresh_token: encryptToken('rt'),
      expires_at: 1_800_000_000,
      scope: IMPORT_SCOPE,
    })
    mockUpdate.mockReturnValue({ set: mockSet.mockReturnValue({ where: mockWhere }) })
  })

  describe('scopes', () => {
    it('refuses a connection holding only the insert scope', async () => {
      mockFindFirst.mockResolvedValueOnce({
        access_token: 'at',
        refresh_token: 'rt',
        scope: `openid email profile ${OWNED}`,
      })
      await expect(listGoogleCalendars(userId)).rejects.toBeInstanceOf(CalendarNotConnectedError)
      expect(mockCalendarListList).not.toHaveBeenCalled()
    })

    it('refuses a connection missing the calendar-list scope', async () => {
      mockFindFirst.mockResolvedValueOnce({
        access_token: 'at',
        refresh_token: 'rt',
        scope: `openid ${OWNED} ${EVENTS_READ}`,
      })
      await expect(
        listGoogleEvents(userId, { calendarId, syncToken: null, now }),
      ).rejects.toBeInstanceOf(CalendarNotConnectedError)
    })

    it('a revoked grant clears the connection, like the insert path', async () => {
      mockCalendarListList.mockRejectedValueOnce(
        Object.assign(new Error('invalid_grant'), {
          response: { data: { error: 'invalid_grant' } },
        }),
      )
      await expect(listGoogleCalendars(userId)).rejects.toBeInstanceOf(CalendarNotConnectedError)
      expect(mockSet).toHaveBeenCalledWith(
        expect.objectContaining({
          access_token: null,
          refresh_token: null,
          scope: 'openid email profile',
        }),
      )
    })
  })

  describe('a token refresh Google refuses without invalid_grant (#753)', () => {
    /** A Gaxios-shaped failure of the OAuth token endpoint: its status is not a Calendar status. */
    const refreshFailure = (status: number): Error =>
      Object.assign(new Error('token endpoint refused'), {
        config: { url: 'https://oauth2.googleapis.com/token' },
        response: { status, data: { error: 'temporarily_unavailable' } },
      })

    it.each([400, 404, 503])(
      'a %i from the token endpoint surfaces as a GoogleTokenRefreshError with no status of its own',
      async (status) => {
        const cause = refreshFailure(status)
        mockEventsList.mockRejectedValueOnce(cause)

        const err: unknown = await listGoogleEvents(userId, {
          calendarId,
          syncToken: null,
          now,
        }).catch((e: unknown) => e)

        expect(err).toBeInstanceOf(GoogleTokenRefreshError)
        expect((err as GoogleTokenRefreshError).cause).toBe(cause)
        expect(googleErrorFields(err).httpStatus).toBeUndefined()
        // Not a revoked grant: the stored connection stays.
        expect(mockSet).not.toHaveBeenCalled()
      },
    )

    it('reads the token endpoint from a URL object too', async () => {
      const cause = Object.assign(refreshFailure(400), {
        config: { url: new URL('https://oauth2.googleapis.com/token') },
      })
      mockEventsList.mockRejectedValueOnce(cause)

      await expect(
        listGoogleEvents(userId, { calendarId, syncToken: null, now }),
      ).rejects.toBeInstanceOf(GoogleTokenRefreshError)
    })

    it.each([404, 410])(
      'a %i from the token endpoint is not read as an expired sync token',
      async (status) => {
        mockEventsList.mockRejectedValueOnce(refreshFailure(status))
        await expect(
          listGoogleEvents(userId, { calendarId, syncToken: 'old', now }),
        ).rejects.toBeInstanceOf(GoogleTokenRefreshError)
      },
    )

    it.each([404, 410])(
      'a %i from the token endpoint is not read as no such item by getGoogleEvent',
      async (status) => {
        mockEventsGet.mockRejectedValueOnce(refreshFailure(status))
        await expect(
          getGoogleEvent(userId, { calendarId, eventId: 'dentist0001' }),
        ).rejects.toBeInstanceOf(GoogleTokenRefreshError)
      },
    )

    it('an events.list status with the same code is passed through untouched', async () => {
      const refusal = gaxiosError(503, {})
      Object.assign(refusal, { config: { url: 'https://www.googleapis.com/calendar/v3/x' } })
      mockEventsList.mockRejectedValueOnce(refusal)

      await expect(listGoogleEvents(userId, { calendarId, syncToken: null, now })).rejects.toBe(
        refusal,
      )
    })
  })

  describe('listGoogleCalendars', () => {
    it('follows every page and returns all entries in order', async () => {
      mockCalendarListList
        .mockResolvedValueOnce({ data: calendarListPage1 })
        .mockResolvedValueOnce({ data: calendarListPage2 })
      const calendars = await listGoogleCalendars(userId)
      expect(calendars.map((c) => c.id)).toEqual([
        'person@example.com',
        'family0123456789@group.calendar.google.com',
        'en.usa#holiday@group.v.calendar.google.com',
        'colleague@example.com',
      ])
      expect(mockCalendarListList).toHaveBeenCalledTimes(2)
      expect(mockCalendarListList.mock.calls[0]![0]).toEqual({
        pageToken: undefined,
        fields: CALENDAR_LIST_FIELDS,
      })
      expect(mockCalendarListList.mock.calls[1]![0]).toEqual({
        pageToken: calendarListPage1.nextPageToken,
        fields: CALENDAR_LIST_FIELDS,
      })
    })

    it('reads a page with no items as empty', async () => {
      mockCalendarListList.mockResolvedValueOnce({ data: {} })
      expect(await listGoogleCalendars(userId)).toEqual([])
    })

    it('stops at the page cap instead of looping forever', async () => {
      mockCalendarListList.mockResolvedValue({ data: { items: [], nextPageToken: 'again' } })
      await expect(listGoogleCalendars(userId)).rejects.toThrow('more than')
      expect(mockCalendarListList).toHaveBeenCalledTimes(MAX_LIST_PAGES)
    })
  })

  describe('listGoogleEvents', () => {
    it('first sync: lists masters (singleEvents=false) from the first-sync window, every page', async () => {
      mockEventsList
        .mockResolvedValueOnce({ data: firstSyncPage1 })
        .mockResolvedValueOnce({ data: firstSyncPage2 })
      const result = await listGoogleEvents(userId, { calendarId, syncToken: null, now })
      expect(result).toEqual({
        kind: 'events',
        events: [...firstSyncPage1.items, ...firstSyncPage2.items],
        nextSyncToken: firstSyncPage2.nextSyncToken,
      })
      const timeMin = new Date(now.getTime() - FIRST_SYNC_PAST_DAYS * MS_PER_DAY).toISOString()
      expect(mockEventsList.mock.calls[0]![0]).toEqual({
        calendarId,
        singleEvents: false,
        maxResults: EVENTS_PAGE_SIZE,
        fields: EVENTS_LIST_FIELDS,
        timeMin,
        pageToken: undefined,
      })
      expect(mockEventsList.mock.calls[1]![0]).toEqual({
        calendarId,
        singleEvents: false,
        maxResults: EVENTS_PAGE_SIZE,
        fields: EVENTS_LIST_FIELDS,
        timeMin,
        pageToken: firstSyncPage1.nextPageToken,
      })
    })

    it('incremental: sends the sync token and no window (Google refuses both together)', async () => {
      mockEventsList.mockResolvedValueOnce({ data: incremental })
      const result = await listGoogleEvents(userId, { calendarId, syncToken: 'tok-1', now })
      expect(result).toEqual({
        kind: 'events',
        events: incremental.items,
        nextSyncToken: incremental.nextSyncToken,
      })
      expect(mockEventsList.mock.calls[0]![0]).toEqual({
        calendarId,
        singleEvents: false,
        maxResults: EVENTS_PAGE_SIZE,
        fields: EVENTS_LIST_FIELDS,
        syncToken: 'tok-1',
        pageToken: undefined,
      })
    })

    it('a 410 Gone is a typed SyncTokenExpired result, not a throw', async () => {
      mockEventsList.mockRejectedValueOnce(gaxiosError(410, syncTokenExpired))
      const result = await listGoogleEvents(userId, { calendarId, syncToken: 'old', now })
      expect(result).toEqual({ kind: 'syncTokenExpired' })
      expect(vi.mocked(logger.info)).toHaveBeenCalledWith(
        { userId },
        'Google sync token expired; a full sync is needed',
      )
    })

    it('reads a 410 from the error code when the response is absent', async () => {
      mockEventsList.mockRejectedValueOnce(Object.assign(new Error('Gone'), { code: 410 }))
      expect(await listGoogleEvents(userId, { calendarId, syncToken: 'old', now })).toEqual({
        kind: 'syncTokenExpired',
      })
    })

    it('a 410 on a later page is still SyncTokenExpired', async () => {
      mockEventsList
        .mockResolvedValueOnce({ data: firstSyncPage1 })
        .mockRejectedValueOnce(gaxiosError(410, syncTokenExpired))
      expect(await listGoogleEvents(userId, { calendarId, syncToken: 'old', now })).toEqual({
        kind: 'syncTokenExpired',
      })
    })

    it('rethrows a 410 during a full list, so a caller cannot loop on it', async () => {
      const gone = gaxiosError(410, syncTokenExpired)
      mockEventsList.mockRejectedValueOnce(gone)
      await expect(listGoogleEvents(userId, { calendarId, syncToken: null, now })).rejects.toBe(
        gone,
      )
    })

    it('rethrows any other failure untouched', async () => {
      const boom = gaxiosError(500, { error: { code: 500 } })
      mockEventsList.mockRejectedValueOnce(boom)
      await expect(listGoogleEvents(userId, { calendarId, syncToken: null, now })).rejects.toBe(
        boom,
      )
      mockEventsList.mockRejectedValueOnce('not an error')
      await expect(listGoogleEvents(userId, { calendarId, syncToken: null, now })).rejects.toBe(
        'not an error',
      )
    })

    it('throws when the last page carries no nextSyncToken', async () => {
      mockEventsList.mockResolvedValueOnce({ data: { items: [] } })
      await expect(listGoogleEvents(userId, { calendarId, syncToken: null, now })).rejects.toThrow(
        'nextSyncToken',
      )
    })

    it('reads a page with no items as empty', async () => {
      mockEventsList.mockResolvedValueOnce({ data: { nextSyncToken: 'next' } })
      expect(await listGoogleEvents(userId, { calendarId, syncToken: 'tok', now })).toEqual({
        kind: 'events',
        events: [],
        nextSyncToken: 'next',
      })
    })

    it('stops at the page cap instead of looping forever', async () => {
      mockEventsList.mockResolvedValue({ data: { items: [], nextPageToken: 'again' } })
      await expect(listGoogleEvents(userId, { calendarId, syncToken: null, now })).rejects.toThrow(
        'more than',
      )
      expect(mockEventsList).toHaveBeenCalledTimes(MAX_LIST_PAGES)
    })
  })

  describe('listGoogleInstances', () => {
    const timeMin = new Date('2027-01-01T00:00:00Z')
    const timeMax = new Date('2027-03-01T00:00:00Z')

    it("pages one master's expanded instances in the window", async () => {
      const a = { id: 'm_1', recurringEventId: 'm' }
      const b = { id: 'm_2', recurringEventId: 'm' }
      mockEventsInstances
        .mockResolvedValueOnce({ data: { items: [a], nextPageToken: 'p2' } })
        .mockResolvedValueOnce({ data: { items: [b] } })
      const result = await listGoogleInstances(userId, {
        calendarId,
        eventId: 'm',
        timeMin,
        timeMax,
      })
      expect(result).toEqual([a, b])
      expect(mockEventsInstances.mock.calls[1]![0]).toEqual({
        calendarId,
        eventId: 'm',
        timeMin: timeMin.toISOString(),
        timeMax: timeMax.toISOString(),
        maxResults: EVENTS_PAGE_SIZE,
        fields: EVENTS_LIST_FIELDS,
        pageToken: 'p2',
      })
    })

    it('reads a page with no items as empty', async () => {
      mockEventsInstances.mockResolvedValueOnce({ data: {} })
      expect(
        await listGoogleInstances(userId, { calendarId, eventId: 'm', timeMin, timeMax }),
      ).toEqual([])
    })
  })

  describe('listGoogleEventsByUid (#377 adoption)', () => {
    const iCalUID = 'meeting@example.test'

    it("pages one meeting's live items in the calendar, masters unexpanded, with no window or token", async () => {
      const master = { id: 'm', iCalUID, recurrence: ['RRULE:FREQ=DAILY'] }
      const override = { id: 'm_1', iCalUID, recurringEventId: 'm' }
      mockEventsList
        .mockResolvedValueOnce({ data: { items: [master], nextPageToken: 'p2' } })
        .mockResolvedValueOnce({ data: { items: [override] } })

      expect(await listGoogleEventsByUid(userId, { calendarId, iCalUID })).toEqual([
        master,
        override,
      ])
      expect(mockEventsList.mock.calls[0]![0]).toEqual({
        calendarId,
        iCalUID,
        singleEvents: false,
        maxResults: EVENTS_PAGE_SIZE,
        fields: EVENTS_LIST_FIELDS,
        pageToken: undefined,
      })
      expect(mockEventsList.mock.calls[1]![0]).toMatchObject({ iCalUID, pageToken: 'p2' })
    })

    it('reads a page with no items as empty', async () => {
      mockEventsList.mockResolvedValueOnce({ data: {} })
      expect(await listGoogleEventsByUid(userId, { calendarId, iCalUID })).toEqual([])
    })

    it('rethrows a Google error, and refuses a connection without the import scopes', async () => {
      mockEventsList.mockRejectedValueOnce(gaxiosError(500, {}))
      await expect(listGoogleEventsByUid(userId, { calendarId, iCalUID })).rejects.toThrow()

      mockFindFirst.mockResolvedValueOnce({
        access_token: 'at',
        refresh_token: 'rt',
        scope: `openid ${OWNED}`,
      })
      await expect(listGoogleEventsByUid(userId, { calendarId, iCalUID })).rejects.toBeInstanceOf(
        CalendarNotConnectedError,
      )
    })
  })

  describe('getGoogleEvent (#740 adoption by Google id)', () => {
    const eventId = 'dentist0001'

    it('reads one item of the calendar by its Google id', async () => {
      const item = { id: eventId, status: 'confirmed' }
      mockEventsGet.mockResolvedValueOnce({ data: item })

      expect(await getGoogleEvent(userId, { calendarId, eventId })).toEqual(item)
      expect(mockEventsGet).toHaveBeenCalledWith({ calendarId, eventId, fields: EVENT_FIELDS })
    })

    it.each([404, 410])('reads a %i as no such item in the calendar', async (status) => {
      mockEventsGet.mockRejectedValueOnce(gaxiosError(status, {}))
      expect(await getGoogleEvent(userId, { calendarId, eventId })).toBeNull()
    })

    it('rethrows any other Google error, and refuses a connection without the import scopes', async () => {
      mockEventsGet.mockRejectedValueOnce(gaxiosError(500, {}))
      await expect(getGoogleEvent(userId, { calendarId, eventId })).rejects.toThrow()

      mockFindFirst.mockResolvedValueOnce({
        access_token: 'at',
        refresh_token: 'rt',
        scope: `openid ${OWNED}`,
      })
      await expect(getGoogleEvent(userId, { calendarId, eventId })).rejects.toBeInstanceOf(
        CalendarNotConnectedError,
      )
    })
  })

  describe('the fields mask (#426): attendee and organizer data is never fetched', () => {
    /** Every Google event field a mapper reads; each is traced to its reader in the PR. */
    const EVENT_FIELDS_READ = [
      'id', // plan.ts, sync.ts: link key
      'etag', // plan.ts: change detection
      'status', // plan.ts, sync.ts: cancelled
      'iCalUID', // sync.ts, plan.ts: cross-calendar uid key
      'recurringEventId', // plan.ts, sync.ts: instance and override parent
      'originalStartTime', // plan.ts, sync.ts: slot of an override
      'recurrence', // google-rrule.ts, plan.ts, sync.ts: rule lines
      'start', // plan.ts eventFields, google-rrule.ts
      'end', // plan.ts eventFields, google-rrule.ts
      'summary', // plan.ts: title
      'description', // plan.ts: description
      'location', // plan.ts: location
      'visibility', // plan.ts googlePrivacy: Google's private flag
      'extendedProperties/private', // google-import.ts: the Cybond marker
    ]
    const CALENDAR_FIELDS_READ = [
      'id',
      'summary',
      'summaryOverride',
      'timeZone',
      'accessRole',
      'primary',
      'backgroundColor', // manage.ts calendarRow, sync.ts colour lookup
    ]
    const NEVER_FETCHED = [
      'attendees',
      'organizer',
      'creator',
      'conferenceData',
      'hangoutLink',
      'htmlLink',
      'reminders',
      'attachments',
    ]

    it('the event mask holds every field a mapper reads', () => {
      expect(EVENT_FIELDS.split(',').sort()).toEqual([...EVENT_FIELDS_READ].sort())
    })

    it('the list mask wraps the event fields with the page and sync tokens', () => {
      expect(EVENTS_LIST_FIELDS).toBe(`nextPageToken,nextSyncToken,items(${EVENT_FIELDS})`)
    })

    it('the calendar-list mask holds every field the calendar mapper reads, and the page token', () => {
      expect(CALENDAR_LIST_FIELDS).toBe(`nextPageToken,items(${CALENDAR_FIELDS_READ.join(',')})`)
    })

    it('no mask names attendee, organizer, creator or meeting data', () => {
      for (const name of NEVER_FETCHED) {
        expect(EVENTS_LIST_FIELDS).not.toContain(name)
        expect(CALENDAR_LIST_FIELDS).not.toContain(name)
      }
    })

    it('sends the mask on events.list (by uid too), events.instances and calendarList.list', async () => {
      mockEventsList.mockResolvedValue({ data: { items: [], nextSyncToken: 't' } })
      mockEventsInstances.mockResolvedValue({ data: {} })
      mockCalendarListList.mockResolvedValue({ data: {} })
      await listGoogleEvents(userId, { calendarId, syncToken: 'tok', now })
      await listGoogleEventsByUid(userId, { calendarId, iCalUID: 'uid-1' })
      await listGoogleInstances(userId, {
        calendarId,
        eventId: 'm',
        timeMin: now,
        timeMax: now,
      })
      await listGoogleCalendars(userId)
      expect(mockEventsList.mock.calls.map((c) => c[0].fields)).toEqual([
        EVENTS_LIST_FIELDS,
        EVENTS_LIST_FIELDS,
      ])
      expect(mockEventsInstances.mock.calls[0]![0].fields).toBe(EVENTS_LIST_FIELDS)
      expect(mockCalendarListList.mock.calls[0]![0].fields).toBe(CALENDAR_LIST_FIELDS)
    })

    it('never logs the calendar id or the iCalUID', async () => {
      mockEventsList.mockResolvedValue({ data: { items: [], nextSyncToken: 't' } })
      await listGoogleEvents(userId, { calendarId, syncToken: 'tok', now })
      await listGoogleEventsByUid(userId, { calendarId, iCalUID: 'uid-secret' })
      const logged = JSON.stringify([
        vi.mocked(logger.info).mock.calls,
        vi.mocked(logger.warn).mock.calls,
        vi.mocked(logger.error).mock.calls,
      ])
      expect(logged).not.toContain(calendarId)
      expect(logged).not.toContain('uid-secret')
    })
  })
})
