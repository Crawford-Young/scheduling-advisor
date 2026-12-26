import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { SETTINGS_MAX_DURATION_S } from '@/lib/google-import'

// The Google import's 'use server' actions (cybond-specs#44): "Sync now" and
// Restore. Identity comes only from auth(); no export takes a userId; the input
// is parsed by a strict schema; both are rate-limited and fail OPEN (not a Cy,
// AI or money path). The cores they call are plain modules taking the userId.

const mockAuth = vi.hoisted(() => vi.fn())
vi.mock('@/auth', () => ({ auth: mockAuth }))
const mockLimit = vi.hoisted(() => vi.fn())
const mockSyncNowLimit = vi.hoisted(() => vi.fn())
vi.mock('@/lib/redis', () => ({
  ratelimit: { limit: mockLimit },
  googleSyncNowRatelimit: { limit: mockSyncNowLimit },
}))
const runs = vi.hoisted(() => ({ syncUserCalendars: vi.fn(), syncPickedCalendars: vi.fn() }))
vi.mock('@/server/google-import/runs', () => runs)
const manage = vi.hoisted(() => ({
  restoreImport: vi.fn(),
  refreshImportCalendars: vi.fn(),
  setImportCalendarSelected: vi.fn(),
}))
vi.mock('@/server/google-import/manage', () => manage)
const logger = vi.hoisted(() => ({ info: vi.fn(), error: vi.fn() }))
vi.mock('@/lib/logger', () => ({ logger }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
/** The tasks the actions handed to `after()`, run by the test when it chooses. */
const afterTasks = vi.hoisted((): (() => Promise<unknown>)[] => [])
vi.mock('next/server', () => ({
  after: (task: () => Promise<unknown>) => {
    afterTasks.push(task)
  },
}))

import { DrizzleQueryError } from 'drizzle-orm/errors'
import { revalidatePath } from 'next/cache'
import {
  refreshGoogleImportCalendars,
  refreshOutlookImportCalendars,
  restoreGoogleImport,
  setGoogleImportCalendarSelected,
  syncGoogleImportNow,
} from '@/server/actions/google-import'
import { OutlookError } from '@/lib/outlook-error'
import { CalendarNotConnectedError } from '@/server/services/errors'

const CAL = 'person@example.com'
const TALLY = { synced: 2, failed: 0, skipped: 1, lostLease: 0, deferred: 0 }
const TOKEN = 'ya29.secret-token'
const URL_WITH_CAL = `https://www.googleapis.com/calendar/v3/calendars/${CAL}/events?access_token=${TOKEN}`

/**
 * Google's refusal as googleapis throws it (#656): a GaxiosError whose message,
 * config and body name the calendar, the URL and the token. Only the status
 * and the allowlisted reason may reach a log.
 */
function googleRefusal(status: number, reason: string, field: 'reason' | 'status' = 'reason') {
  return Object.assign(new Error(`${URL_WITH_CAL} refused for ${CAL}`), {
    name: 'GaxiosError',
    config: { url: URL_WITH_CAL, headers: { Authorization: `Bearer ${TOKEN}` } },
    response: {
      status,
      data: {
        error: {
          code: status,
          message: `Calendar ${CAL} refused`,
          ...(field === 'reason' ? { errors: [{ reason, message: URL_WITH_CAL }] } : {}),
          ...(field === 'status' ? { status: reason } : {}),
        },
      },
    },
  })
}

/** Nothing of the error's own text, its URL, the calendar id or the token was logged. */
function expectNothingHostileLogged(): void {
  const logged = JSON.stringify(logger.error.mock.calls)
  for (const secret of [CAL, TOKEN, 'googleapis', 'refused', 'Bearer']) {
    expect(logged).not.toContain(secret)
  }
}

/** A failed statement as drizzle throws it: the driver error wrapped in a DrizzleQueryError (#661). */
function wrappedQueryError(): DrizzleQueryError {
  return new DrizzleQueryError('select 1 where x = $1', [CAL], new RangeError('driver failure'))
}

/**
 * #407 review: a Settings action's function dies at the page's maxDuration,
 * counted from the request's start, so each round's deadline runs from the
 * instant the action began, measured before auth (here auth takes two seconds).
 */
const REQUEST_START = new Date('2027-01-05T12:00:00Z')
const AUTH_MS = 2_000
const SETTINGS_LIFETIME = {
  startedMs: REQUEST_START.getTime(),
  maxDurationS: SETTINGS_MAX_DURATION_S,
}

/** Freezes the clock at the request's start; auth moves it on before answering. */
function startRequest(): void {
  vi.useFakeTimers({ now: REQUEST_START, toFake: ['Date'] })
  onTestFinished(() => {
    vi.useRealTimers()
  })
  mockAuth.mockImplementationOnce(async () => {
    vi.setSystemTime(REQUEST_START.getTime() + AUTH_MS)
    return { user: { id: 'u1' } }
  })
}

beforeEach(() => {
  vi.clearAllMocks()
  afterTasks.length = 0
  mockAuth.mockResolvedValue({ user: { id: 'u1' } })
  mockLimit.mockResolvedValue({ success: true })
  mockSyncNowLimit.mockResolvedValue({ success: true })
  runs.syncUserCalendars.mockResolvedValue(TALLY)
  runs.syncPickedCalendars.mockResolvedValue(TALLY)
  manage.restoreImport.mockResolvedValue(undefined)
  manage.refreshImportCalendars.mockResolvedValue({ calendars: 3, newlySelected: [] })
  manage.setImportCalendarSelected.mockResolvedValue(undefined)
})

describe('syncGoogleImportNow', () => {
  it("syncs the session user's calendars within the request's lifetime and returns the tally", async () => {
    startRequest()
    expect(await syncGoogleImportNow()).toEqual({ data: TALLY })
    expect(runs.syncUserCalendars).toHaveBeenCalledExactlyOnceWith('u1', SETTINGS_LIFETIME)
    expect(revalidatePath).toHaveBeenCalledWith('/', 'layout')
  })

  // #407: a press costs up to 20 calendar syncs, so it has its own, slower
  // window, and never spends the shared limiter the other actions share.
  it('spends its own limiter, never the shared one (#407)', async () => {
    await syncGoogleImportNow()
    expect(mockSyncNowLimit).toHaveBeenCalledExactlyOnceWith('u1')
    expect(mockLimit).not.toHaveBeenCalled()
  })

  it('refuses a signed-out caller', async () => {
    mockAuth.mockResolvedValueOnce(null)
    expect(await syncGoogleImportNow()).toMatchObject({ code: 'unauthorized' })
    expect(runs.syncUserCalendars).not.toHaveBeenCalled()
  })

  it('refuses a caller over the rate limit', async () => {
    mockSyncNowLimit.mockResolvedValueOnce({ success: false })
    expect(await syncGoogleImportNow()).toMatchObject({ code: 'rate_limited' })
    expect(runs.syncUserCalendars).not.toHaveBeenCalled()
  })

  it('fails OPEN when the limiter is unreachable', async () => {
    mockSyncNowLimit.mockRejectedValueOnce(new Error('upstash down'))
    const reported = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    expect(await syncGoogleImportNow()).toEqual({ data: TALLY })
    reported.mockRestore()
  })

  it('answers failed when the round throws, logging only the error name', async () => {
    runs.syncUserCalendars.mockRejectedValueOnce(
      Object.assign(new Error(`params: ${CAL}`), { name: 'NeonDbError' }),
    )
    expect(await syncGoogleImportNow()).toMatchObject({ code: 'failed' })
    expect(logger.error).toHaveBeenCalledWith(
      { userId: 'u1', errorName: 'NeonDbError' },
      'Google import sync now failed',
    )
    expect(JSON.stringify(logger.error.mock.calls)).not.toContain(CAL)
  })

  it("logs Google's status and reason when the round throws a Google refusal", async () => {
    runs.syncUserCalendars.mockRejectedValueOnce(googleRefusal(429, 'rateLimitExceeded'))
    expect(await syncGoogleImportNow()).toEqual({ error: 'Sync failed, try again', code: 'failed' })
    expect(logger.error).toHaveBeenCalledWith(
      {
        userId: 'u1',
        errorName: 'GaxiosError',
        httpStatus: 429,
        googleReason: 'rateLimitExceeded',
      },
      'Google import sync now failed',
    )
    expectNothingHostileLogged()
  })
})

describe('restoreGoogleImport', () => {
  it("restores one of the session user's calendars", async () => {
    expect(await restoreGoogleImport({ calendarId: CAL })).toEqual({ data: null })
    expect(manage.restoreImport).toHaveBeenCalledWith('u1', CAL, expect.any(Date))
    expect(revalidatePath).toHaveBeenCalledWith('/settings')
  })

  it.each([
    ['no object', undefined],
    ['an empty id', { calendarId: '' }],
    ["Google's primary alias", { calendarId: 'primary' }],
    ['an over-long id', { calendarId: 'x'.repeat(1025) }],
    ['an extra key such as a user id', { calendarId: CAL, userId: 'u2' }],
  ])('refuses %s', async (_label, input) => {
    expect(await restoreGoogleImport(input)).toMatchObject({ code: 'invalid' })
    expect(manage.restoreImport).not.toHaveBeenCalled()
  })

  it('refuses a signed-out caller', async () => {
    mockAuth.mockResolvedValueOnce({ user: {} })
    expect(await restoreGoogleImport({ calendarId: CAL })).toMatchObject({ code: 'unauthorized' })
  })

  it('refuses a caller over the rate limit', async () => {
    mockLimit.mockResolvedValueOnce({ success: false })
    expect(await restoreGoogleImport({ calendarId: CAL })).toMatchObject({
      code: 'rate_limited',
    })
    expect(manage.restoreImport).not.toHaveBeenCalled()
  })

  it('answers failed when the restore throws, logging only the error name', async () => {
    manage.restoreImport.mockRejectedValueOnce(new TypeError(`params: ${CAL}`))
    expect(await restoreGoogleImport({ calendarId: CAL })).toMatchObject({ code: 'failed' })
    expect(logger.error).toHaveBeenCalledWith(
      { userId: 'u1', errorName: 'TypeError' },
      'Google import restore failed',
    )
  })

  it("logs Google's status and reason when the restore throws a Google refusal", async () => {
    manage.restoreImport.mockRejectedValueOnce(googleRefusal(404, 'notFound'))
    expect(await restoreGoogleImport({ calendarId: CAL })).toMatchObject({ code: 'failed' })
    expect(logger.error).toHaveBeenCalledWith(
      { userId: 'u1', errorName: 'GaxiosError', httpStatus: 404, googleReason: 'notFound' },
      'Google import restore failed',
    )
    expectNothingHostileLogged()
  })
})

describe('refreshOutlookImportCalendars', () => {
  it("refreshes the session user's Outlook calendars and syncs the newly selected one", async () => {
    manage.refreshImportCalendars.mockResolvedValueOnce({ calendars: 2, newlySelected: ['o:1'] })
    expect(await refreshOutlookImportCalendars()).toEqual({ data: { calendars: 2 } })
    expect(manage.refreshImportCalendars).toHaveBeenCalledExactlyOnceWith(
      'u1',
      expect.any(Date),
      'outlook',
    )
    expect(revalidatePath).toHaveBeenCalledWith('/settings')
    expect(afterTasks).toHaveLength(1)
  })

  it('refuses a signed-out caller and one over the rate limit', async () => {
    mockAuth.mockResolvedValueOnce(null)
    expect(await refreshOutlookImportCalendars()).toMatchObject({ code: 'unauthorized' })
    mockLimit.mockResolvedValueOnce({ success: false })
    expect(await refreshOutlookImportCalendars()).toMatchObject({ code: 'rate_limited' })
    expect(manage.refreshImportCalendars).not.toHaveBeenCalled()
  })

  it('asks for the connection when there is none, or while Outlook is off', async () => {
    manage.refreshImportCalendars.mockRejectedValueOnce(new CalendarNotConnectedError())
    expect(await refreshOutlookImportCalendars()).toEqual({
      error: 'Connect Outlook Calendar first',
      code: 'not_connected',
    })
  })

  it('answers failed when Microsoft refuses, logging the status alone', async () => {
    manage.refreshImportCalendars.mockRejectedValueOnce(
      new OutlookError('graph', 'ServiceNotAvailable', 503),
    )
    expect(await refreshOutlookImportCalendars()).toEqual({
      error: 'Could not load your calendars, try again',
      code: 'failed',
    })
    expect(logger.error).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ userId: 'u1', errorName: 'OutlookError', httpStatus: 503 }),
      'Outlook import calendar refresh failed',
    )
  })
})

describe('refreshGoogleImportCalendars', () => {
  it("refreshes the session user's calendar list and says how many Google listed", async () => {
    expect(await refreshGoogleImportCalendars()).toEqual({ data: { calendars: 3 } })
    expect(manage.refreshImportCalendars).toHaveBeenCalledWith('u1', expect.any(Date), 'google')
    expect(mockLimit).toHaveBeenCalledWith('u1')
    expect(revalidatePath).toHaveBeenCalledWith('/settings')
    // Nothing newly selected: no sync is scheduled.
    expect(afterTasks).toEqual([])
  })

  it('starts the first sync of each calendar it newly selected, one at a time (review m4)', async () => {
    const team = 'team@example.com'
    manage.refreshImportCalendars.mockResolvedValueOnce({
      calendars: 3,
      newlySelected: [CAL, team],
    })
    startRequest()

    expect(await refreshGoogleImportCalendars()).toEqual({ data: { calendars: 3 } })
    expect(runs.syncPickedCalendars).not.toHaveBeenCalled()
    expect(afterTasks).toHaveLength(1)

    // One bounded round, the same as Sync now's (#414, #411): one at a time,
    // a thrown run does not stop the next (runs.test.ts).
    await afterTasks[0]!()
    expect(runs.syncPickedCalendars).toHaveBeenCalledExactlyOnceWith(
      'u1',
      [CAL, team],
      SETTINGS_LIFETIME,
    )
  })

  it('refuses a signed-out caller and one over the rate limit', async () => {
    mockAuth.mockResolvedValueOnce(null)
    expect(await refreshGoogleImportCalendars()).toMatchObject({ code: 'unauthorized' })
    mockLimit.mockResolvedValueOnce({ success: false })
    expect(await refreshGoogleImportCalendars()).toMatchObject({ code: 'rate_limited' })
    expect(manage.refreshImportCalendars).not.toHaveBeenCalled()
  })

  it('answers not_connected when the grant lacks the import scopes', async () => {
    manage.refreshImportCalendars.mockRejectedValueOnce(new CalendarNotConnectedError())
    expect(await refreshGoogleImportCalendars()).toMatchObject({ code: 'not_connected' })
  })

  it('answers failed on any other error, logging only the error name', async () => {
    manage.refreshImportCalendars.mockRejectedValueOnce(
      Object.assign(new Error(`params: ${CAL}`), { name: 'GaxiosError' }),
    )
    expect(await refreshGoogleImportCalendars()).toMatchObject({ code: 'failed' })
    expect(afterTasks).toEqual([])
    expect(logger.error).toHaveBeenCalledWith(
      { userId: 'u1', errorName: 'GaxiosError' },
      'Google import calendar refresh failed',
    )
    expect(JSON.stringify(logger.error.mock.calls)).not.toContain(CAL)
  })

  it.each([
    ['accessNotConfigured', googleRefusal(403, 'accessNotConfigured')],
    ['SERVICE_DISABLED', googleRefusal(403, 'SERVICE_DISABLED', 'status')],
  ])('answers not_set_up when Google says the API is off (403, %s)', async (reason, error) => {
    manage.refreshImportCalendars.mockRejectedValueOnce(error)
    expect(await refreshGoogleImportCalendars()).toEqual({
      error: "Google Calendar access isn't set up for Cybond yet.",
      code: 'not_set_up',
    })
    expect(afterTasks).toEqual([])
    expect(revalidatePath).not.toHaveBeenCalled()
    expect(logger.error).toHaveBeenCalledExactlyOnceWith(
      {
        userId: 'u1',
        errorName: 'GaxiosError',
        httpStatus: 403,
        googleReason: reason,
      },
      'Google import calendar refresh failed',
    )
    expectNothingHostileLogged()
  })

  it.each([
    ['a 401', googleRefusal(401, 'authError'), 'authError'],
    [
      'a 403 for another reason',
      googleRefusal(403, 'insufficientPermissions'),
      'insufficientPermissions',
    ],
    [
      'the API-off reason on another status',
      googleRefusal(400, 'accessNotConfigured'),
      'accessNotConfigured',
    ],
    ['a reason off the list', googleRefusal(403, 'keyInvalid'), 'other'],
  ])(
    "keeps today's message for %s, logging Google's status and reason",
    async (_l, error, reason) => {
      manage.refreshImportCalendars.mockRejectedValueOnce(error)
      expect(await refreshGoogleImportCalendars()).toEqual({
        error: 'Could not load your calendars, try again',
        code: 'failed',
      })
      expect(logger.error).toHaveBeenCalledWith(
        {
          userId: 'u1',
          errorName: 'GaxiosError',
          httpStatus: error.response.status,
          googleReason: reason,
        },
        'Google import calendar refresh failed',
      )
      expectNothingHostileLogged()
    },
  )
})

describe('setGoogleImportCalendarSelected', () => {
  it.each([true, false])("sets selected = %s on the session user's calendar", async (selected) => {
    expect(await setGoogleImportCalendarSelected({ calendarId: CAL, selected })).toEqual({
      data: null,
    })
    expect(manage.setImportCalendarSelected).toHaveBeenCalledWith(
      'u1',
      CAL,
      selected,
      expect.any(Date),
    )
    expect(revalidatePath).toHaveBeenCalledWith('/settings')
  })

  it.each([
    ['no object', undefined],
    ['a missing flag', { calendarId: CAL }],
    ["Google's primary alias", { calendarId: 'primary', selected: true }],
    ['an extra key such as a user id', { calendarId: CAL, selected: true, userId: 'u2' }],
  ])('refuses %s', async (_label, input) => {
    expect(await setGoogleImportCalendarSelected(input)).toMatchObject({ code: 'invalid' })
    expect(manage.setImportCalendarSelected).not.toHaveBeenCalled()
  })

  it('refuses a signed-out caller', async () => {
    mockAuth.mockResolvedValueOnce(null)
    expect(
      await setGoogleImportCalendarSelected({ calendarId: CAL, selected: true }),
    ).toMatchObject({ code: 'unauthorized' })
  })

  it.each([true, false])(
    'answers failed when the write throws (selected = %s), syncing nothing',
    async (selected) => {
      manage.setImportCalendarSelected.mockRejectedValueOnce(new TypeError(`params: ${CAL}`))
      expect(await setGoogleImportCalendarSelected({ calendarId: CAL, selected })).toMatchObject({
        code: 'failed',
      })
      expect(logger.error).toHaveBeenCalledWith(
        { userId: 'u1', errorName: 'TypeError' },
        'Google import calendar select failed',
      )
      expect(afterTasks).toEqual([])
    },
  )

  it("logs Google's status and reason when the write throws a Google refusal", async () => {
    manage.setImportCalendarSelected.mockRejectedValueOnce(googleRefusal(403, 'forbidden'))
    expect(
      await setGoogleImportCalendarSelected({ calendarId: CAL, selected: true }),
    ).toMatchObject({ code: 'failed' })
    expect(logger.error).toHaveBeenCalledWith(
      { userId: 'u1', errorName: 'GaxiosError', httpStatus: 403, googleReason: 'forbidden' },
      'Google import calendar select failed',
    )
    expectNothingHostileLogged()
  })

  it("starts the selected calendar's first sync after the response, not an hour later", async () => {
    startRequest()
    await setGoogleImportCalendarSelected({ calendarId: CAL, selected: true })
    expect(runs.syncPickedCalendars).not.toHaveBeenCalled()
    expect(afterTasks).toHaveLength(1)

    await afterTasks[0]!()
    expect(runs.syncPickedCalendars).toHaveBeenCalledExactlyOnceWith('u1', [CAL], SETTINGS_LIFETIME)
  })

  it('schedules no sync for a deselect', async () => {
    await setGoogleImportCalendarSelected({ calendarId: CAL, selected: false })
    expect(afterTasks).toEqual([])
    expect(runs.syncPickedCalendars).not.toHaveBeenCalled()
  })

  it('logs a thrown first sync by its error name only, never the calendar id', async () => {
    runs.syncPickedCalendars.mockRejectedValueOnce(new TypeError(`params: ${CAL}`))
    await setGoogleImportCalendarSelected({ calendarId: CAL, selected: true })

    await expect(afterTasks[0]!()).resolves.toBeUndefined()
    expect(logger.error).toHaveBeenCalledWith(
      { userId: 'u1', errorName: 'TypeError' },
      'Google import first sync threw',
    )
    expect(JSON.stringify(logger.error.mock.calls)).not.toContain(CAL)
  })

  it("logs Google's status and reason when a first sync throws a Google refusal", async () => {
    runs.syncPickedCalendars.mockRejectedValueOnce(googleRefusal(401, 'UNAUTHENTICATED', 'status'))
    await setGoogleImportCalendarSelected({ calendarId: CAL, selected: true })

    await expect(afterTasks[0]!()).resolves.toBeUndefined()
    expect(logger.error).toHaveBeenCalledWith(
      {
        userId: 'u1',
        errorName: 'GaxiosError',
        httpStatus: 401,
        googleReason: 'UNAUTHENTICATED',
      },
      'Google import first sync threw',
    )
    expectNothingHostileLogged()
  })
})

describe('logged error class of a failed statement (#661)', () => {
  it('names the driver error, not DrizzleQueryError, on every failure site', async () => {
    runs.syncUserCalendars.mockRejectedValueOnce(wrappedQueryError())
    await syncGoogleImportNow()
    manage.restoreImport.mockRejectedValueOnce(wrappedQueryError())
    await restoreGoogleImport({ calendarId: CAL })
    manage.refreshImportCalendars.mockRejectedValueOnce(wrappedQueryError())
    await refreshGoogleImportCalendars()
    manage.setImportCalendarSelected.mockRejectedValueOnce(wrappedQueryError())
    await setGoogleImportCalendarSelected({ calendarId: CAL, selected: false })
    manage.refreshImportCalendars.mockResolvedValueOnce({ calendars: 1, newlySelected: [CAL] })
    runs.syncPickedCalendars.mockRejectedValueOnce(wrappedQueryError())
    await refreshGoogleImportCalendars()
    await afterTasks[0]!()

    const logged = logger.error.mock.calls.map(([fields, message]) => [fields.errorName, message])
    expect(logged).toEqual([
      ['RangeError', 'Google import sync now failed'],
      ['RangeError', 'Google import restore failed'],
      ['RangeError', 'Google import calendar refresh failed'],
      ['RangeError', 'Google import calendar select failed'],
      ['RangeError', 'Google import first sync threw'],
    ])
    expect(JSON.stringify(logger.error.mock.calls)).not.toContain(CAL)
  })
})
