import { render, screen, within } from '@testing-library/react'
import { describe, expect, it, vi, beforeEach, onTestFinished } from 'vitest'
import CalendarPage, { maxDuration } from './page'

const authMock = vi.fn()
const getUserEventsMock = vi.fn()
const safeDeleteExpiredEventsMock = vi.fn()
const safeGenerateEventsMock = vi.fn()
const getCalendarPrefsMock = vi.fn()
const getSeriesForUserMock = vi.fn()
const getPendingFirstRunMock = vi.fn()
const getCalendarConnectionMock = vi.fn()
const getOutlookConnectionMock = vi.fn()
const getTokenBalanceMock = vi.fn()
const getActiveSignupDealMock = vi.fn()
const getDayReflectionMock = vi.fn()
const getDayNoteMock = vi.fn()
const getKnownViewerTimeZoneMock = vi.fn()
const getMyTemplatesMock = vi.fn()
const getMyGearNamesMock = vi.fn()
const saveEventAsTemplateMock = vi.hoisted(() => vi.fn())

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>()
  return {
    ...actual,
    ViewTransition: ({
      children,
      enter,
      exit,
      default: defaultTransition,
    }: {
      readonly children: React.ReactNode
      readonly enter?: string
      readonly exit?: string
      readonly default?: string
    }) => (
      <div
        data-testid="view-transition"
        data-enter={enter}
        data-exit={exit}
        data-default={defaultTransition}
      >
        {children}
      </div>
    ),
  }
})

vi.mock('@/auth', () => ({ auth: () => authMock() }))

vi.mock('next/navigation', () => ({
  redirect: vi.fn(() => {
    throw new Error('REDIRECT')
  }),
}))

vi.mock('@/server/queries/events', () => ({
  getUserEvents: () => getUserEventsMock(),
}))

vi.mock('@/server/actions/event-ttl', () => ({
  safeDeleteExpiredEvents: () => safeDeleteExpiredEventsMock(),
}))

vi.mock('@/server/actions/event-generation', () => ({
  safeGenerateEvents: () => safeGenerateEventsMock(),
}))

vi.mock('@/server/queries/calendar-prefs', () => ({
  getCalendarPrefs: () => getCalendarPrefsMock(),
}))

vi.mock('@/server/queries/series', () => ({
  getSeriesForUser: (...args: unknown[]) => getSeriesForUserMock(...args),
}))

vi.mock('@/server/queries/first-run', () => ({
  getPendingFirstRun: () => getPendingFirstRunMock(),
}))

vi.mock('@/server/queries/google-calendar-connection', () => ({
  getCalendarConnection: (...args: unknown[]) => getCalendarConnectionMock(...args),
}))

vi.mock('@/server/queries/outlook-connection', () => ({
  getOutlookConnection: (...args: unknown[]) => getOutlookConnectionMock(...args),
}))

vi.mock('@/server/queries/tokens', () => ({
  getTokenBalance: (...args: unknown[]) => getTokenBalanceMock(...args),
}))

vi.mock('@/server/promotions', () => ({
  getActiveSignupDeal: () => getActiveSignupDealMock(),
}))

vi.mock('@/server/queries/day-reflection', () => ({
  getDayReflection: (...args: unknown[]) => getDayReflectionMock(...args),
}))

vi.mock('@/server/queries/day-ratings', () => ({
  getDayNote: (date: string) => getDayNoteMock(date),
}))

vi.mock('@/server/viewer-zone', () => ({
  getKnownViewerTimeZone: () => getKnownViewerTimeZoneMock(),
}))

vi.mock('@/server/queries/event-templates', () => ({
  getMyTemplates: () => getMyTemplatesMock(),
}))

vi.mock('@/server/queries/gear', () => ({ getMyGearNames: () => getMyGearNamesMock() }))

vi.mock('@/server/actions/event-templates', () => ({
  saveEventAsTemplate: saveEventAsTemplateMock,
}))

vi.mock('@/components/calendar/check-in-prompt', () => ({
  CheckInPrompt: (props: Record<string, unknown>) => (
    <div data-testid="check-in-prompt" data-props={JSON.stringify(props)} />
  ),
}))

vi.mock('@/components/first-run/first-run', () => ({
  FirstRun: (props: Record<string, unknown>) => (
    <div data-testid="first-run" data-props={JSON.stringify(props)}>
      <h1>Welcome to Cybond</h1>
    </div>
  ),
}))

// The on-read Google sync (cybond-specs#44): the real scheduling module runs,
// with Next's after() and the sync itself mocked.
const afterMock = vi.hoisted(() => vi.fn())
const syncIfStaleMock = vi.hoisted(() => vi.fn())
vi.mock('next/server', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/server')>()),
  after: afterMock,
}))
vi.mock('@/server/google-import/runs', () => ({ syncIfStale: syncIfStaleMock }))

// The "a Google change overwrites your edit" flag (#444): the reader is mocked,
// and the real rule (`eventFollowsGoogle`) decides each event's boolean.
const importedTargetsMock = vi.hoisted(() => vi.fn())
// #674 C: the Google calendar colours of the session user's imported rows.
const importedColorsMock = vi.hoisted(() => vi.fn())
vi.mock('@/server/google-import/links', () => ({
  importedTargets: importedTargetsMock,
  importedColors: importedColorsMock,
}))

// The moved sessions "Keep private" is offered for.
const keepPrivateOffersMock = vi.hoisted(() => vi.fn())
vi.mock('@/server/queries/keep-private', () => ({ getKeepPrivateOffers: keepPrivateOffersMock }))

vi.mock('@/lib/report-error', () => ({ reportMessage: vi.fn() }))
import { reportMessage } from '@/lib/report-error'
vi.mock('@/lib/logger', () => ({ logger: { error: vi.fn() } }))
import { logger } from '@/lib/logger'

interface MockClientEvent {
  readonly id: string
  readonly status: string
  readonly fixed?: boolean
  readonly locationVisible?: boolean
  readonly descriptionVisible?: boolean
  readonly details?: readonly unknown[]
  readonly tracked?: boolean
  readonly remindMinutesBefore?: number | null
  readonly seriesId?: string | null
  readonly seriesSlot?: number
  readonly imported?: boolean
  readonly importLinked?: boolean
  readonly colorHex?: string | null
}

vi.mock('@/components/calendar/calendar-client', () => ({
  CalendarClient: ({
    view,
    date,
    events,
    sessionSummaries,
    detailViews,
    seriesInfo,
    shareDetailsByDefault,
    newEventTemplateKey,
    myTemplates,
    saveEventAsTemplate,
    calendarConnected,
    asleepRows,
    ...rest
  }: {
    calendarConnected?: boolean
    asleepRows?: unknown
    view?: string
    date?: string
    shareDetailsByDefault?: boolean
    newEventTemplateKey?: string
    events: readonly MockClientEvent[]
    sessionSummaries?: Readonly<Record<string, string>>
    detailViews?: Readonly<Record<string, readonly unknown[]>>
    seriesInfo?: Readonly<Record<string, unknown>>
    myTemplates?: readonly { readonly name: string }[]
    saveEventAsTemplate?: unknown
  }) => (
    <div
      data-testid="calendar-client"
      data-calendar-connected={String(calendarConnected)}
      data-asleep-rows={JSON.stringify(asleepRows)}
      data-my-templates={JSON.stringify(myTemplates?.map((t) => t.name) ?? null)}
      data-my-template-rows={JSON.stringify(myTemplates)}
      data-save-is-the-action={String(saveEventAsTemplate === saveEventAsTemplateMock)}
      data-session-summaries={JSON.stringify(sessionSummaries ?? null)}
      data-detail-views={JSON.stringify(detailViews ?? null)}
      data-series-info={JSON.stringify(seriesInfo ?? null)}
      data-event-details={JSON.stringify(events.map((e) => e.details ?? null))}
      data-view={view ?? 'client-decides'}
      data-date={date ?? 'client-decides'}
      data-event-count={String(events.length)}
      data-evt0-id={events[0]?.id ?? ''}
      data-evt0-has-activity-id={String('activityId' in (events[0] ?? {}))}
      data-has-activities-prop={String('activities' in rest)}
      data-evt0-status={events[0]?.status ?? ''}
      data-evt0-fixed={String(events[0]?.fixed ?? '')}
      data-evt0-tracked={String(events[0]?.tracked ?? '')}
      data-evt0-remind={String(events[0]?.remindMinutesBefore ?? '')}
      data-evt0-series-id={String(events[0]?.seriesId)}
      data-evt0-series-slot={String(events[0]?.seriesSlot)}
      data-imported={JSON.stringify(events.map((e) => [e.id, e.imported]))}
      data-import-linked={JSON.stringify(events.map((e) => [e.id, e.importLinked]))}
      data-color-hexes={JSON.stringify(
        events.map((e) => [e.id, 'colorHex' in e ? e.colorHex : 'absent']),
      )}
      data-events-json={JSON.stringify(events)}
      data-evt0-location-visible={String(events[0]?.locationVisible ?? '')}
      data-evt0-description-visible={String(events[0]?.descriptionVisible ?? '')}
      data-new-event-template={newEventTemplateKey ?? 'none'}
      data-share-details-by-default={String(shareDetailsByDefault ?? '')}
    />
  ),
}))

function makeSession() {
  return { user: { id: 'user-1' } }
}

function makeEvent(overrides: Record<string, unknown> = {}) {
  return {
    id: 'evt-1',
    userId: 'user-1',
    seriesId: null,
    tracked: false,
    title: 'Session',
    description: null,
    location: null,
    startAt: new Date('2026-06-01T09:00:00.000Z'),
    endAt: new Date('2026-06-01T10:00:00.000Z'),
    allDay: false,
    status: 'pending',
    fixed: false,
    color: null,
    createdAt: new Date('2026-06-01T00:00:00.000Z'),
    updatedAt: new Date('2026-06-01T00:00:00.000Z'),
    ...overrides,
  }
}

describe('CalendarPage', () => {
  beforeEach(() => {
    authMock.mockReset().mockResolvedValue(makeSession())
    getUserEventsMock.mockReset().mockResolvedValue([])
    safeDeleteExpiredEventsMock.mockReset().mockResolvedValue(undefined)
    safeGenerateEventsMock.mockReset().mockResolvedValue(undefined)
    getCalendarPrefsMock.mockReset().mockResolvedValue(null)
    getSeriesForUserMock.mockReset().mockResolvedValue([])
    getPendingFirstRunMock.mockReset().mockResolvedValue(null)
    getCalendarConnectionMock.mockReset().mockResolvedValue('not_connected')
    getOutlookConnectionMock.mockReset().mockResolvedValue(null)
    getTokenBalanceMock.mockReset().mockResolvedValue(0)
    getActiveSignupDealMock.mockReset().mockResolvedValue(null)
    getDayReflectionMock.mockReset().mockResolvedValue(null)
    getDayNoteMock.mockReset().mockResolvedValue(null)
    getKnownViewerTimeZoneMock.mockReset().mockResolvedValue('America/New_York')
    getMyTemplatesMock.mockReset().mockResolvedValue([])
    getMyGearNamesMock.mockReset().mockResolvedValue([])
    afterMock.mockReset()
    syncIfStaleMock.mockReset()
    importedTargetsMock.mockReset().mockResolvedValue({
      eventIds: new Set(),
      keptEventIds: new Set(),
      seriesIds: new Set(),
      unfixedSeriesIds: new Set(),
      outlookIds: new Set(),
    })
    importedColorsMock.mockReset().mockResolvedValue({ events: new Map(), series: new Map() })
    keepPrivateOffersMock.mockReset().mockResolvedValue(new Set())
  })

  // Use on /templates/browse links here; only a known key reaches the client.
  it.each([
    ['team-meeting', 'team-meeting'],
    ['no-such-template', 'none'],
    [undefined, 'none'],
    [['team-meeting', 'birthday'], 'none'],
  ])('hands the client the official template %j names as %s', async (template, key) => {
    render(await CalendarPage({ searchParams: Promise.resolve({ template }) }))
    expect(screen.getByTestId('calendar-client')).toHaveAttribute('data-new-event-template', key)
  })

  it('offers Keep private on the events its owner-only read names, and no other', async () => {
    keepPrivateOffersMock.mockResolvedValue(new Set(['evt-moved']))
    getUserEventsMock.mockResolvedValue([
      makeEvent({ id: 'evt-moved' }),
      makeEvent({ id: 'evt-own' }),
    ])

    render(await CalendarPage({ searchParams: Promise.resolve({}) }))

    expect(keepPrivateOffersMock).toHaveBeenCalledExactlyOnceWith('user-1')
    const events = JSON.parse(screen.getByTestId('calendar-client').dataset.eventsJson!) as {
      id: string
      offerKeepPrivate?: boolean
    }[]
    expect(events.map((e) => [e.id, e.offerKeepPrivate])).toEqual([
      ['evt-moved', true],
      ['evt-own', undefined],
    ])
  })

  // #674 C: an imported event shows its Google calendar's colour on the
  // owner's own calendar. The reader is mocked; the real rule
  // (`importedEventColor`) decides each event's colour.
  describe('Google calendar colours', () => {
    it("reads the session user's colours, by the id auth() gave, and none for the first run", async () => {
      render(await CalendarPage({ searchParams: Promise.resolve({}) }))
      expect(importedColorsMock).toHaveBeenCalledExactlyOnceWith('user-1')
      importedColorsMock.mockClear()
      getPendingFirstRunMock.mockResolvedValue({ name: 'A' })
      render(await CalendarPage({ searchParams: Promise.resolve({}) }))
      expect(importedColorsMock).not.toHaveBeenCalled()
    })

    it('colours linked events and imported series, past and completed ones too, unless the person picked a colour', async () => {
      importedColorsMock.mockResolvedValue({
        events: new Map([
          ['evt-linked', '#0b8043'],
          ['evt-picked', '#0b8043'],
          ['evt-done', '#d50000'],
        ]),
        series: new Map([['ser-imported', '#039be5']]),
      })
      getUserEventsMock.mockResolvedValue([
        makeEvent({ id: 'evt-linked' }),
        makeEvent({ id: 'occ-imported', seriesId: 'ser-imported' }),
        makeEvent({ id: 'evt-picked', color: 'violet' }),
        makeEvent({ id: 'evt-done', status: 'completed' }),
        makeEvent({ id: 'evt-own' }),
        makeEvent({ id: 'occ-own', seriesId: 'ser-own' }),
      ])
      render(await CalendarPage({ searchParams: Promise.resolve({}) }))
      const hexes = JSON.parse(screen.getByTestId('calendar-client').dataset.colorHexes!) as unknown
      expect(hexes).toEqual([
        ['evt-linked', '#0b8043'],
        ['occ-imported', '#039be5'],
        ['evt-picked', 'absent'],
        ['evt-done', '#d50000'],
        ['evt-own', 'absent'],
        ['occ-own', 'absent'],
      ])
    })

    it('never sends a stored value that is not #rrggbb: the event keeps the normal palette', async () => {
      importedColorsMock.mockResolvedValue({
        events: new Map([['evt-linked', 'red;background:url(x)']]),
        series: new Map(),
      })
      getUserEventsMock.mockResolvedValue([makeEvent({ id: 'evt-linked' })])
      render(await CalendarPage({ searchParams: Promise.resolve({}) }))
      const client = screen.getByTestId('calendar-client')
      expect(JSON.parse(client.dataset.colorHexes!)).toEqual([['evt-linked', 'absent']])
      expect(client.dataset.eventsJson).not.toContain('url(x)')
    })
  })

  // #444: only a boolean per event crosses to the client, true for the events
  // a Google change would rewrite (upcoming, pending, linked or generated by an
  // imported series that is not fixed).
  describe('imported from Google', () => {
    const SOON = new Date(Date.now() + 86_400_000)
    const SOON_END = new Date(Date.now() + 90_000_000)
    const upcoming = (overrides: Record<string, unknown>) =>
      makeEvent({ startAt: SOON, endAt: SOON_END, ...overrides })

    it("reads the session user's import links, by the id auth() gave", async () => {
      render(await CalendarPage({ searchParams: Promise.resolve({}) }))
      expect(importedTargetsMock).toHaveBeenCalledExactlyOnceWith('user-1', expect.any(Date))
    })

    it('reads no links for the first run, which shows no events', async () => {
      getPendingFirstRunMock.mockResolvedValue({ name: 'A' })
      render(await CalendarPage({ searchParams: Promise.resolve({}) }))
      expect(importedTargetsMock).not.toHaveBeenCalled()
    })

    it('marks the linked event and the occurrence of an unfixed imported series only', async () => {
      importedTargetsMock.mockResolvedValue({
        eventIds: new Set(['evt-linked', 'evt-past', 'evt-done']),
        keptEventIds: new Set(),
        seriesIds: new Set(['ser-open', 'ser-fixed']),
        unfixedSeriesIds: new Set(['ser-open']),
        outlookIds: new Set(),
      })
      getUserEventsMock.mockResolvedValue([
        upcoming({ id: 'evt-linked' }),
        upcoming({ id: 'occ-open', seriesId: 'ser-open' }),
        upcoming({ id: 'occ-fixed-series', seriesId: 'ser-fixed' }),
        upcoming({ id: 'evt-own' }),
        upcoming({ id: 'occ-own', seriesId: 'ser-own' }),
        makeEvent({ id: 'evt-past' }),
        upcoming({ id: 'evt-done', status: 'completed' }),
      ])
      render(await CalendarPage({ searchParams: Promise.resolve({}) }))
      const flags = JSON.parse(screen.getByTestId('calendar-client').dataset.imported!) as unknown
      expect(flags).toEqual([
        ['evt-linked', true],
        ['occ-open', true],
        ['occ-fixed-series', false],
        ['evt-own', false],
        ['occ-own', false],
        ['evt-past', false],
        ['evt-done', false],
      ])
    })

    it('names Outlook on an imported event from there, and no calendar on the others', async () => {
      importedTargetsMock.mockResolvedValue({
        eventIds: new Set(['evt-google', 'evt-outlook']),
        keptEventIds: new Set(),
        seriesIds: new Set(),
        unfixedSeriesIds: new Set(),
        outlookIds: new Set(['evt-outlook']),
      })
      getUserEventsMock.mockResolvedValue([
        upcoming({ id: 'evt-google' }),
        upcoming({ id: 'evt-outlook' }),
        upcoming({ id: 'evt-own' }),
      ])
      render(await CalendarPage({ searchParams: Promise.resolve({}) }))
      const sent = JSON.parse(
        screen.getByTestId('calendar-client').dataset.eventsJson!,
      ) as readonly Record<string, unknown>[]
      expect(sent.map((event) => event.importedFrom)).toEqual([undefined, 'outlook', undefined])
    })

    it('marks an event with its own active link, apart from one that follows its series', async () => {
      importedTargetsMock.mockResolvedValue({
        eventIds: new Set(['ovr-linked']),
        keptEventIds: new Set(),
        seriesIds: new Set(['ser-open']),
        unfixedSeriesIds: new Set(['ser-open']),
        outlookIds: new Set(),
      })
      getUserEventsMock.mockResolvedValue([
        upcoming({ id: 'ovr-linked', seriesId: 'ser-open' }),
        upcoming({ id: 'occ-open', seriesId: 'ser-open' }),
        upcoming({ id: 'evt-own' }),
      ])
      render(await CalendarPage({ searchParams: Promise.resolve({}) }))
      const flags = JSON.parse(
        screen.getByTestId('calendar-client').dataset.importLinked!,
      ) as unknown
      expect(flags).toEqual([
        ['ovr-linked', true],
        ['occ-open', false],
        ['evt-own', false],
      ])
    })

    // #450: an override keeps its series id, but a detached link (its own or
    // its master's) means the sync never writes it again.
    it('leaves a kept override unmarked, though its series is imported and not fixed', async () => {
      importedTargetsMock.mockResolvedValue({
        eventIds: new Set(),
        keptEventIds: new Set(['ovr-kept']),
        seriesIds: new Set(['ser-open']),
        unfixedSeriesIds: new Set(['ser-open']),
        outlookIds: new Set(),
      })
      getUserEventsMock.mockResolvedValue([
        upcoming({ id: 'ovr-kept', seriesId: 'ser-open' }),
        upcoming({ id: 'occ-open', seriesId: 'ser-open' }),
      ])
      render(await CalendarPage({ searchParams: Promise.resolve({}) }))
      const flags = JSON.parse(screen.getByTestId('calendar-client').dataset.imported!) as unknown
      expect(flags).toEqual([
        ['ovr-kept', false],
        ['occ-open', true],
      ])
    })

    // #819: the skeleton holds a place for the rows the grid opens with.
    it('works out the asleep rows in the zone, hours, view and date of this request', async () => {
      getCalendarPrefsMock.mockResolvedValue({
        workingHoursStart: 540,
        workingHoursEnd: 1020,
        dayOverrides: null,
      })
      getUserEventsMock.mockResolvedValue([
        // 08:00–08:30 in New York on 7 March 2028: before the 09:00 wake.
        upcoming({
          startAt: new Date('2028-03-07T13:00:00.000Z'),
          endAt: new Date('2028-03-07T13:30:00.000Z'),
        }),
      ])
      const searchParams = Promise.resolve({ view: 'day', date: '2028-03-07' })
      render(await CalendarPage({ searchParams }))
      const row = { before: true, after: false }
      expect(JSON.parse(screen.getByTestId('calendar-client').dataset.asleepRows!)).toEqual({
        phone: row,
        desktop: row,
      })
    })

    it('names no asleep rows before the browser has told the server its zone', async () => {
      getKnownViewerTimeZoneMock.mockResolvedValue(null)
      render(await CalendarPage({ searchParams: Promise.resolve({}) }))
      // Rows worked out in UTC would be another zone's, a resize of their own.
      expect(screen.getByTestId('calendar-client').dataset.asleepRows).toBeUndefined()
    })

    it('reads the links at the instant it judges each event by', async () => {
      vi.useFakeTimers({ toFake: ['Date'] })
      try {
        vi.setSystemTime(new Date('2027-01-05T12:00:00.000Z'))
        render(await CalendarPage({ searchParams: Promise.resolve({}) }))
        expect(importedTargetsMock).toHaveBeenCalledExactlyOnceWith(
          'user-1',
          new Date('2027-01-05T12:00:00.000Z'),
        )
      } finally {
        vi.useRealTimers()
      }
    })

    it('marks a linked event that is fixed too: the dialog reads its live Fixed switch', async () => {
      importedTargetsMock.mockResolvedValue({
        eventIds: new Set(['evt-linked']),
        keptEventIds: new Set(),
        seriesIds: new Set(),
        unfixedSeriesIds: new Set(),
        outlookIds: new Set(),
      })
      getUserEventsMock.mockResolvedValue([upcoming({ id: 'evt-linked', fixed: true })])
      render(await CalendarPage({ searchParams: Promise.resolve({}) }))
      const client = screen.getByTestId('calendar-client')
      expect(JSON.parse(client.dataset.imported!)).toEqual([['evt-linked', true]])
      expect(client.dataset.evt0Fixed).toBe('true')
    })

    it('sends the client the boolean and nothing else of the import', async () => {
      importedTargetsMock.mockResolvedValue({
        eventIds: new Set(['evt-linked']),
        keptEventIds: new Set(),
        seriesIds: new Set(['ser-open']),
        unfixedSeriesIds: new Set(['ser-open']),
        outlookIds: new Set(),
      })
      getUserEventsMock.mockResolvedValue([upcoming({ id: 'evt-linked' })])
      render(await CalendarPage({ searchParams: Promise.resolve({}) }))
      const sent = screen.getByTestId('calendar-client').dataset.eventsJson!
      expect(sent).toContain('"imported":true')
      expect(sent).not.toMatch(/eventIds|seriesIds|google|calendarId|etag/i)
    })
  })

  // cybond-specs#44: no scheduler. The calendar view serves the stored rows and
  // hands the session user's stale-import sync to after(), never waiting on it.
  it("schedules the session user's Google sync after the response, without awaiting it", async () => {
    // after() runs the task at once here, and the sync never settles: the page
    // still renders, so it does not wait on the sync.
    afterMock.mockImplementation((task: () => unknown) => {
      void task()
    })
    syncIfStaleMock.mockReturnValue(new Promise(() => {}))
    // #407 review: the function dies at maxDuration counted from the request's
    // start, so the sync's lifetime is the page's maxDuration from the instant the
    // page began, measured before its reads (here auth takes two seconds).
    const REQUEST_START = new Date('2027-01-05T12:00:00Z')
    const AUTH_MS = 2_000
    vi.useFakeTimers({ now: REQUEST_START, toFake: ['Date'] })
    onTestFinished(() => {
      vi.useRealTimers()
    })
    authMock.mockImplementationOnce(async () => {
      vi.setSystemTime(REQUEST_START.getTime() + AUTH_MS)
      return makeSession()
    })
    render(await CalendarPage({ searchParams: Promise.resolve({}) }))
    expect(screen.getByTestId('calendar-client')).toBeInTheDocument()
    expect(afterMock).toHaveBeenCalledTimes(1)
    await vi.waitFor(() =>
      expect(syncIfStaleMock).toHaveBeenCalledExactlyOnceWith('user-1', {
        startedMs: REQUEST_START.getTime(),
        maxDurationS: maxDuration,
      }),
    )
  })

  // #407 review: the page's server work and the after() sync it schedules live
  // within its maxDuration; pinned here, never a platform default.
  it('pins its maxDuration to 60 seconds', () => {
    const CALENDAR_MAX_DURATION_S = 60
    expect(maxDuration).toBe(CALENDAR_MAX_DURATION_S)
  })

  it('schedules no sync for the first run, which shows no stored events', async () => {
    getPendingFirstRunMock.mockResolvedValue({ name: 'A' })
    render(await CalendarPage({ searchParams: Promise.resolve({}) }))
    expect(afterMock).not.toHaveBeenCalled()
  })

  // cybond-specs#31: My templates reach both calendar dialogs, and Save as
  // template is the server action itself, handed down as a prop.
  it("passes the owner's templates and the save action to the calendar", async () => {
    getMyTemplatesMock.mockResolvedValue([{ id: 't1', name: 'Leg day', needs: [] }])
    const { getByTestId } = render(await CalendarPage({ searchParams: Promise.resolve({}) }))
    expect(getByTestId('calendar-client')).toHaveAttribute('data-my-templates', '["Leg day"]')
    expect(getByTestId('calendar-client')).toHaveAttribute('data-save-is-the-action', 'true')
  })

  describe('gear on My templates', () => {
    const NEEDY = { id: 't1', name: 'Leg day', needs: ['Bench', 'Desk'] }

    async function rows(): Promise<unknown> {
      const { getByTestId } = render(await CalendarPage({ searchParams: Promise.resolve({}) }))
      return JSON.parse(getByTestId('calendar-client').getAttribute('data-my-template-rows')!)
    }

    it('hands down only what is missing, never the gear list or what is owned', async () => {
      getMyTemplatesMock.mockResolvedValue([NEEDY, { id: 't2', name: 'Read', needs: [] }])
      getMyGearNamesMock.mockResolvedValue(['Desk', 'Kettle'])
      expect(await rows()).toEqual([
        { id: 't1', name: 'Leg day', missingGear: ['Bench'] },
        { id: 't2', name: 'Read' },
      ])
      expect(document.body.innerHTML).not.toContain('Kettle')
      const read = getMyGearNamesMock.mock.invocationCallOrder[0]!
      expect(read).toBeLessThan(afterMock.mock.invocationCallOrder[0]!)
    })

    it('marks nothing while the gear list is empty', async () => {
      getMyTemplatesMock.mockResolvedValue([NEEDY])
      expect(await rows()).toEqual([{ id: 't1', name: 'Leg day' }])
    })

    it('reads no gear when no template needs any', async () => {
      getMyTemplatesMock.mockResolvedValue([{ id: 't2', name: 'Read', needs: [] }])
      await rows()
      expect(getMyGearNamesMock).not.toHaveBeenCalled()
    })

    it('keeps the templates, unmarked, when the gear read fails', async () => {
      const error = new Error('down')
      getMyTemplatesMock.mockResolvedValue([NEEDY])
      getMyGearNamesMock.mockRejectedValue(error)
      expect(await rows()).toEqual([{ id: 't1', name: 'Leg day' }])
      expect(logger.error).toHaveBeenCalledWith({ error }, 'calendar gear read failed')
    })
  })

  it('reads no templates for the first run (slice 1 offers them in the calendar only)', async () => {
    getPendingFirstRunMock.mockResolvedValue({ name: 'A' })
    render(await CalendarPage({ searchParams: Promise.resolve({}) }))
    expect(getMyTemplatesMock).not.toHaveBeenCalled()
  })

  it('sweeps TTL then generation before reading events', async () => {
    await CalendarPage({ searchParams: Promise.resolve({}) })
    const deleteOrder = safeDeleteExpiredEventsMock.mock.invocationCallOrder[0]!
    const generateOrder = safeGenerateEventsMock.mock.invocationCallOrder[0]!
    const eventsOrder = getUserEventsMock.mock.invocationCallOrder[0]!
    expect(deleteOrder).toBeLessThan(generateOrder)
    expect(generateOrder).toBeLessThan(eventsOrder)
  })

  // axe page-has-heading-one (#104). The calendar toolbar carries the visible
  // context, so the page heading is for assistive tech only.
  it('names the page with one visually hidden h1', async () => {
    render(await CalendarPage({ searchParams: Promise.resolve({}) }))
    // getByRole throws unless exactly one h1 matches.
    const heading = screen.getByRole('heading', { level: 1 })
    expect(heading).toHaveTextContent('Calendar')
    expect(heading).toHaveClass('sr-only')
  })

  // cybond-specs#25: a min-full flex column, so a growing view (Month) fills
  // the scroller's height; content taller than it still scrolls.
  it('lays the page out as a column at least as tall as the scroller', async () => {
    render(await CalendarPage({ searchParams: Promise.resolve({}) }))
    const page = screen.getByRole('heading', { level: 1 }).parentElement
    expect(page).toHaveClass('flex', 'min-h-full', 'flex-col')
    // #760: no width cap, the grid takes the whole content width (no mini-month column since #47).
    expect(page).not.toHaveClass('max-w-5xl')
    expect(page).not.toHaveClass('mx-auto')
  })

  it('redirects to /login when unauthenticated', async () => {
    authMock.mockResolvedValueOnce(null as never)
    await expect(CalendarPage({ searchParams: Promise.resolve({}) })).rejects.toThrow('REDIRECT')
    const { redirect } = await import('next/navigation')
    expect(redirect).toHaveBeenLastCalledWith('/login?callbackUrl=%2Fcalendar')
  })

  it('passes a valid ?view= and ?date= through unchanged', async () => {
    const { getByTestId } = render(
      await CalendarPage({
        searchParams: Promise.resolve({ view: 'month', date: '2026-06-03' }),
      }),
    )
    expect(getByTestId('calendar-client')).toHaveAttribute('data-view', 'month')
    expect(getByTestId('calendar-client')).toHaveAttribute('data-date', '2026-06-03')
  })

  // Links from before 3 days replaced 4 days keep their date as the first day.
  it('opens a retired ?view=4day as 3 days on the same date', async () => {
    const { getByTestId } = render(
      await CalendarPage({
        searchParams: Promise.resolve({ view: '4day', date: '2026-06-03' }),
      }),
    )
    expect(getByTestId('calendar-client')).toHaveAttribute('data-view', '3day')
    expect(getByTestId('calendar-client')).toHaveAttribute('data-date', '2026-06-03')
  })

  // Older links and bookmarks still carry the pre-views ?week=.
  it('falls back to a legacy ?week= for the date when ?date= is absent', async () => {
    const { getByTestId } = render(
      await CalendarPage({ searchParams: Promise.resolve({ week: '2026-06-01' }) }),
    )
    expect(getByTestId('calendar-client')).toHaveAttribute('data-date', '2026-06-01')
    expect(getByTestId('calendar-client')).toHaveAttribute('data-view', 'client-decides')
  })

  it('prefers ?date= over a legacy ?week=', async () => {
    const { getByTestId } = render(
      await CalendarPage({
        searchParams: Promise.resolve({ date: '2026-06-03', week: '2026-06-01' }),
      }),
    )
    expect(getByTestId('calendar-client')).toHaveAttribute('data-date', '2026-06-03')
  })

  // The server's zone is not the viewer's (issue #98): with no usable date the
  // page passes none and the browser picks today; with no usable view the
  // browser picks this device's last view, else the width default.
  it('leaves the view and date to the browser for malformed params', async () => {
    const { getByTestId } = render(
      await CalendarPage({
        searchParams: Promise.resolve({ view: 'year', date: 'garbage', week: '2026-02-30' }),
      }),
    )
    expect(getByTestId('calendar-client')).toHaveAttribute('data-view', 'client-decides')
    expect(getByTestId('calendar-client')).toHaveAttribute('data-date', 'client-decides')
  })

  it('leaves the view and date to the browser when the params are absent', async () => {
    const { getByTestId } = render(await CalendarPage({ searchParams: Promise.resolve({}) }))
    expect(getByTestId('calendar-client')).toHaveAttribute('data-view', 'client-decides')
    expect(getByTestId('calendar-client')).toHaveAttribute('data-date', 'client-decides')
  })

  it.each([
    ['connected', true, 0],
    ['not_connected', false, 0],
    // Connected still, so no "Connect" is offered: the notice asks for the reconnect.
    ['reconnect_needed', true, 1],
  ] as const)(
    'tells the calendar whether Google is connected (%s)',
    async (status, calendarConnected, notices) => {
      getCalendarConnectionMock.mockResolvedValueOnce(status)
      const { getByTestId } = render(await CalendarPage({ searchParams: Promise.resolve({}) }))
      expect(getCalendarConnectionMock).toHaveBeenCalledExactlyOnceWith('user-1')
      expect(getByTestId('calendar-client')).toHaveAttribute(
        'data-calendar-connected',
        String(calendarConnected),
      )
      expect(
        screen.queryAllByText(/^Cybond no longer has access to Google Calendar\./),
      ).toHaveLength(notices)
    },
  )

  it.each([
    ['reconnect_needed', 1],
    ['connected', 0],
    [null, 0],
  ] as const)(
    'asks for an Outlook reconnect only when it is needed, apart from Google (%s)',
    async (status, notices) => {
      getOutlookConnectionMock.mockResolvedValueOnce(status)
      const { getByTestId } = render(await CalendarPage({ searchParams: Promise.resolve({}) }))
      expect(getOutlookConnectionMock).toHaveBeenCalledExactlyOnceWith('user-1')
      expect(
        screen.queryAllByText(/^Cybond no longer has access to Outlook Calendar\./),
      ).toHaveLength(notices)
      expect(
        screen.queryByText(/^Cybond no longer has access to Google Calendar\./),
      ).not.toBeInTheDocument()
      // Cy adds events to Google only, so Outlook never counts as connected here.
      expect(getByTestId('calendar-client')).toHaveAttribute('data-calendar-connected', 'false')
    },
  )

  it('maps events to client props, threading status/fixed and no activityId', async () => {
    getUserEventsMock.mockResolvedValueOnce([makeEvent({ status: 'completed', fixed: true })])
    const { getByTestId } = render(await CalendarPage({ searchParams: Promise.resolve({}) }))
    const client = getByTestId('calendar-client')
    expect(client).toHaveAttribute('data-event-count', '1')
    expect(client).toHaveAttribute('data-evt0-id', 'evt-1')
    expect(client).toHaveAttribute('data-evt0-has-activity-id', 'false')
    expect(client).toHaveAttribute('data-evt0-status', 'completed')
    expect(client).toHaveAttribute('data-evt0-fixed', 'true')
  })

  // cybond-specs#8: the row's Shared flags seed the edit dialog, and the
  // account's shareDetailsByDefault seeds the create dialogs.
  it('threads each event’s Shared flags and the shareDetailsByDefault pref', async () => {
    getCalendarPrefsMock.mockResolvedValueOnce({ shareDetailsByDefault: true })
    getUserEventsMock.mockResolvedValueOnce([
      makeEvent({ locationVisible: true, descriptionVisible: false }),
    ])
    const { getByTestId } = render(await CalendarPage({ searchParams: Promise.resolve({}) }))
    const client = getByTestId('calendar-client')
    expect(client).toHaveAttribute('data-evt0-location-visible', 'true')
    expect(client).toHaveAttribute('data-evt0-description-visible', 'false')
    expect(client).toHaveAttribute('data-share-details-by-default', 'true')
  })

  // cybond-specs#5: tracking and the lead time seed the edit dialog's Remind me.
  it('threads each event’s tracking and reminder lead time', async () => {
    getUserEventsMock.mockResolvedValueOnce([makeEvent({ tracked: true, remindMinutesBefore: 0 })])
    const { getByTestId } = render(await CalendarPage({ searchParams: Promise.resolve({}) }))
    const client = getByTestId('calendar-client')
    expect(client).toHaveAttribute('data-evt0-tracked', 'true')
    expect(client).toHaveAttribute('data-evt0-remind', '0')
  })

  // cybond-specs#26 part 2: a series occurrence asks "This event / All in series".
  it('threads each event’s seriesId, null for a one-off', async () => {
    getUserEventsMock.mockResolvedValueOnce([makeEvent({ seriesId: 'series-9' })])
    const first = render(await CalendarPage({ searchParams: Promise.resolve({}) }))
    expect(first.getByTestId('calendar-client')).toHaveAttribute('data-evt0-series-id', 'series-9')
    first.unmount()

    getUserEventsMock.mockResolvedValueOnce([makeEvent()])
    const second = render(await CalendarPage({ searchParams: Promise.resolve({}) }))
    expect(second.getByTestId('calendar-client')).toHaveAttribute('data-evt0-series-id', 'null')
  })

  // cybond-specs#46: the popover and the edit dialog say how a series repeats.
  // Only the words, the link, whether some weekday has its own title or time,
  // the series' zone, its times of each day and what it shares (its blocks by
  // id, no text) reach the client, from the session user's own series.
  it("gives the calendar each of the session user's series in words, with its link", async () => {
    getSeriesForUserMock.mockResolvedValue([
      {
        id: 'series-9',
        title: 'Morning walk',
        freq: 'weekly',
        weekdays: [1, 3, 5],
        dayOfMonth: null,
        nthOrdinal: null,
        nthWeekday: null,
        month: null,
        timeZone: 'Europe/Berlin',
        startMinutes: 540,
        dayVariants: [{ weekday: 1, title: 'Long walk' }],
        slots: [{ slot: 2, startMinutes: 1080, durationMin: 30, weekdays: [3] }],
        visibility: 'friends',
        locationVisible: true,
        descriptionVisible: false,
        details: [{ id: 'n1', kind: 'note', text: 'Bring water', shared: true }],
      },
      {
        id: 'series-10',
        title: 'Rent',
        freq: 'monthly',
        weekdays: null,
        dayOfMonth: 3,
        nthOrdinal: null,
        nthWeekday: null,
        month: null,
        startMinutes: 540,
        dayVariants: [],
        slots: [],
        visibility: 'private',
        locationVisible: false,
        descriptionVisible: false,
        details: [],
      },
    ])
    const { getByTestId } = render(await CalendarPage({ searchParams: Promise.resolve({}) }))
    expect(getSeriesForUserMock).toHaveBeenCalledExactlyOnceWith('user-1')
    expect(JSON.parse(getByTestId('calendar-client').dataset.seriesInfo!)).toEqual({
      'series-9': {
        pattern: 'Mon, Wed, Fri at 9:00 AM, 6:00 PM (Wed): 1 variant',
        href: '/events?edit=series-9',
        hasVariants: true,
        timeZone: 'Europe/Berlin',
        times: [
          { weekday: 1, slot: 0, startMinutes: 540 },
          { weekday: 3, slot: 0, startMinutes: 540 },
          { weekday: 3, slot: 2, startMinutes: 1080 },
          { weekday: 5, slot: 0, startMinutes: 540 },
        ],
        sharing: {
          visibility: 'friends',
          locationVisible: true,
          descriptionVisible: false,
          details: [{ id: 'n1', shared: true }],
        },
      },
      'series-10': {
        pattern: 'Monthly on the 3rd',
        href: '/events?edit=series-10',
        hasVariants: false,
        timeZone: 'UTC',
        times: [],
        sharing: {
          visibility: 'private',
          locationVisible: false,
          descriptionVisible: false,
          details: [],
        },
      },
    })
  })

  it("names a series' times of the day on the person's own clock", async () => {
    getCalendarPrefsMock.mockResolvedValueOnce({ use24h: true })
    getSeriesForUserMock.mockResolvedValue([
      {
        id: 'series-9',
        freq: 'daily',
        weekdays: null,
        startMinutes: 540,
        dayVariants: [],
        slots: [{ slot: 1, startMinutes: 1080, durationMin: 30 }],
      },
    ])
    const { getByTestId } = render(await CalendarPage({ searchParams: Promise.resolve({}) }))
    expect(JSON.parse(getByTestId('calendar-client').dataset.seriesInfo!)).toMatchObject({
      'series-9': { pattern: 'Every day at 9:00, 18:00' },
    })
  })

  it('threads each event’s slot, the time of its series it stands for', async () => {
    getUserEventsMock.mockResolvedValueOnce([makeEvent({ seriesId: 'series-9', seriesSlot: 2 })])
    const { getByTestId } = render(await CalendarPage({ searchParams: Promise.resolve({}) }))
    expect(getByTestId('calendar-client')).toHaveAttribute('data-evt0-series-slot', '2')
  })

  it('reads no series for the first run', async () => {
    getPendingFirstRunMock.mockResolvedValue({ name: 'A' })
    render(await CalendarPage({ searchParams: Promise.resolve({}) }))
    expect(getSeriesForUserMock).not.toHaveBeenCalled()
  })

  it('defaults shareDetailsByDefault to false with no prefs row', async () => {
    const { getByTestId } = render(await CalendarPage({ searchParams: Promise.resolve({}) }))
    expect(getByTestId('calendar-client')).toHaveAttribute('data-share-details-by-default', 'false')
  })

  it('filters out events without a start/end time (unschedulable)', async () => {
    getUserEventsMock.mockResolvedValueOnce([
      makeEvent({ id: 'timed' }),
      makeEvent({ id: 'no-start', startAt: null }),
      makeEvent({ id: 'no-end', endAt: null }),
    ])
    const { getByTestId } = render(await CalendarPage({ searchParams: Promise.resolve({}) }))
    const client = getByTestId('calendar-client')
    expect(client).toHaveAttribute('data-event-count', '1')
    expect(client).toHaveAttribute('data-evt0-id', 'timed')
  })

  it('threads no activity templates to the client (activities retired)', async () => {
    const { getByTestId } = render(await CalendarPage({ searchParams: Promise.resolve({}) }))
    expect(getByTestId('calendar-client')).toHaveAttribute('data-has-activities-prop', 'false')
  })

  it("builds session summaries from each event's own exercise block, never the series'", async () => {
    const plan = (names: readonly string[]) => ({
      routes: [
        {
          id: 'r',
          name: 'R',
          items: names.map((name, i) => ({
            id: `i${i}`,
            name,
            dose: { kind: 'duration', minutes: 5 },
            cues: [],
          })),
        },
      ],
    })
    const exercise = (names: readonly string[]) => [
      { id: 'ex', kind: 'exercise', plan: plan(names) },
    ]
    getUserEventsMock.mockResolvedValueOnce([
      makeEvent({ id: 'own', seriesId: null, details: exercise(['Squat', 'Row']) }),
      makeEvent({ id: 'from-series', seriesId: 'ser-1', details: [] }),
      makeEvent({ id: 'none', seriesId: null, details: [] }),
    ])
    getSeriesForUserMock.mockResolvedValue([{ id: 'ser-1', details: exercise(['Pigeon']) }])

    const { getByTestId } = render(await CalendarPage({ searchParams: Promise.resolve({}) }))

    // An occurrence whose block was removed stays without one: the series is
    // read for its pattern words only (cybond-specs#46), never for its plan.
    expect(
      JSON.parse(getByTestId('calendar-client').getAttribute('data-session-summaries')!),
    ).toEqual({ own: '2 items · Squat, Row' })
  })

  it('threads each event’s validated details and builds the popover detail views', async () => {
    const note = { id: 'n1', kind: 'note', text: 'Bring chalk' }
    vi.mocked(reportMessage).mockClear()
    getUserEventsMock.mockResolvedValueOnce([
      makeEvent({ id: 'noted', details: [note] }),
      makeEvent({ id: 'corrupt', details: [{ id: 'x', kind: 'video' }] }),
      makeEvent({ id: 'unmigrated' }),
    ])

    const { getByTestId } = render(await CalendarPage({ searchParams: Promise.resolve({}) }))
    const client = getByTestId('calendar-client')

    expect(JSON.parse(client.getAttribute('data-event-details')!)).toEqual([
      [{ ...note, shared: false }],
      [],
      [],
    ])
    expect(JSON.parse(client.getAttribute('data-detail-views')!)).toEqual({ noted: [note] })
    // A corrupt list is reported once, not again by the session-summary pass.
    expect(reportMessage).toHaveBeenCalledTimes(1)
    expect(reportMessage).toHaveBeenCalledWith('Invalid details on event; ignoring them')
  })

  it('wraps the page in a reveal ViewTransition (no StaggerReveal)', async () => {
    const { getByTestId } = render(await CalendarPage({ searchParams: Promise.resolve({}) }))
    const viewTransition = getByTestId('view-transition')
    expect(viewTransition).toHaveAttribute('data-enter', 'reveal-enter')
    expect(viewTransition).toHaveAttribute('data-default', 'none')
    expect(within(viewTransition).getByTestId('calendar-client')).toBeInTheDocument()
  })

  // The evening "Check in on today" card: today's day check-in, from the same
  // read as /reflections, decides whether it can show at all.
  describe('check-in prompt', () => {
    function reflectionEvent(id: string, overrides: Record<string, unknown> = {}) {
      return {
        id,
        title: id,
        timeLabel: '9:00 AM',
        answer: null,
        note: '',
        checkedIn: false,
        sessionCheckIn: false,
        ...overrides,
      }
    }

    // #676: after() flips the render's work unit to the "after" phase once the
    // request closes (a client abort), and from then on headers()/cookies()/auth()
    // throw in that render. So the sync is scheduled only after the page's last
    // request-scoped read, never between them.
    it('schedules the sync only after every request-scoped read of the page', async () => {
      getDayReflectionMock.mockResolvedValue({
        dayLabel: 'Monday, December 7',
        date: '2026-12-07',
        rating: null,
        events: [reflectionEvent('walk')],
      })
      await CalendarPage({ searchParams: Promise.resolve({}) })
      const scheduled = afterMock.mock.invocationCallOrder[0]!
      for (const read of [
        authMock,
        getCalendarPrefsMock,
        getPendingFirstRunMock,
        getUserEventsMock,
        getDayReflectionMock,
        getKnownViewerTimeZoneMock,
        getMyTemplatesMock,
        getDayNoteMock,
      ]) {
        expect(read).toHaveBeenCalled()
        expect(Math.max(...read.mock.invocationCallOrder)).toBeLessThan(scheduled)
      }
    })

    function promptProps(): Record<string, unknown> {
      return JSON.parse(screen.getByTestId('check-in-prompt').getAttribute('data-props')!)
    }

    const WALK = makeEvent({
      id: 'walk',
      startAt: new Date('2026-12-07T14:00:00.000Z'),
      endAt: new Date('2026-12-07T15:00:00.000Z'),
    })
    const GYM = makeEvent({
      id: 'gym',
      startAt: new Date('2026-12-07T23:00:00.000Z'),
      endAt: new Date('2026-12-08T00:00:00.000Z'),
    })
    const TOMORROW = makeEvent({
      id: 'tomorrow',
      startAt: new Date('2026-12-08T14:00:00.000Z'),
      endAt: new Date('2026-12-08T15:00:00.000Z'),
    })

    it('hands the card today’s events, the viewer’s zone and the unsaved day, above the grid', async () => {
      getUserEventsMock.mockResolvedValue([WALK, GYM, TOMORROW])
      getDayNoteMock.mockResolvedValue('long walk')
      getDayReflectionMock.mockResolvedValue({
        dayLabel: 'Monday, December 7',
        date: '2026-12-07',
        rating: 4,
        events: [
          reflectionEvent('walk'),
          reflectionEvent('gym', { answer: 'did', checkedIn: true, sessionCheckIn: true }),
        ],
      })
      render(await CalendarPage({ searchParams: Promise.resolve({}) }))
      expect(promptProps()).toEqual({
        userId: 'user-1',
        timeZone: 'America/New_York',
        events: [
          { start: '2026-12-07T14:00:00.000Z', end: '2026-12-07T15:00:00.000Z' },
          { start: '2026-12-07T23:00:00.000Z', end: '2026-12-08T00:00:00.000Z' },
        ],
        checkedIn: false,
        // The day's rating (cybond-specs#34), saved on the card against this date.
        date: '2026-12-07',
        rating: 4,
        // That day's private note, read for the owner alone.
        note: 'long walk',
      })
      expect(getDayNoteMock).toHaveBeenCalledTimes(1)
      expect(getDayNoteMock).toHaveBeenCalledWith('2026-12-07')
      const prompt = screen.getByTestId('check-in-prompt')
      expect(prompt.compareDocumentPosition(screen.getByTestId('calendar-client'))).toBe(
        Node.DOCUMENT_POSITION_FOLLOWING,
      )
    })

    it('hands the day read the session user and the one zone lookup, so it repeats neither', async () => {
      await CalendarPage({ searchParams: Promise.resolve({}) })
      expect(getKnownViewerTimeZoneMock).toHaveBeenCalledTimes(1)
      expect(getDayReflectionMock).toHaveBeenCalledWith({
        userId: 'user-1',
        timeZone: 'America/New_York',
      })
    })

    it('renders the page without the card, and logs, when the day read fails', async () => {
      const failure = new Error('db down')
      getDayReflectionMock.mockRejectedValue(failure)
      getUserEventsMock.mockResolvedValue([WALK])
      render(await CalendarPage({ searchParams: Promise.resolve({}) }))
      expect(screen.getByTestId('calendar-client')).toBeInTheDocument()
      expect(screen.queryByTestId('check-in-prompt')).not.toBeInTheDocument()
      expect(getDayNoteMock).not.toHaveBeenCalled()
      expect(logger.error).toHaveBeenCalledWith(
        { error: failure },
        'calendar day reflection read failed',
      )
    })

    it('lets an event with no end time feed the card, ending at its start', async () => {
      const OPEN_ENDED = makeEvent({
        id: 'open',
        startAt: new Date('2026-12-07T16:00:00.000Z'),
        endAt: null,
      })
      getUserEventsMock.mockResolvedValue([OPEN_ENDED])
      getDayReflectionMock.mockResolvedValue({
        dayLabel: 'Monday, December 7',
        date: '2026-12-07',
        rating: null,
        events: [reflectionEvent('open')],
      })
      render(await CalendarPage({ searchParams: Promise.resolve({}) }))
      expect(promptProps()).toMatchObject({
        events: [{ start: '2026-12-07T16:00:00.000Z', end: '2026-12-07T16:00:00.000Z' }],
      })
    })

    it('reads no note when the card cannot mount', async () => {
      await CalendarPage({ searchParams: Promise.resolve({}) })
      getDayReflectionMock.mockResolvedValue({
        dayLabel: 'Monday, December 7',
        date: '2026-12-07',
        rating: 4,
        events: [],
      })
      await CalendarPage({ searchParams: Promise.resolve({}) })
      expect(getDayNoteMock).not.toHaveBeenCalled()
    })

    // #280: the note read waits on the day read alone (it needs the date), not
    // on the events, templates and import reads beside it.
    it('reads the note in parallel with the other reads', async () => {
      let landEvents: (events: unknown[]) => void = () => undefined
      getUserEventsMock.mockReturnValue(new Promise((resolve) => (landEvents = resolve)))
      getDayReflectionMock.mockResolvedValue({
        dayLabel: 'Monday, December 7',
        date: '2026-12-07',
        rating: 4,
        events: [reflectionEvent('walk')],
      })
      getDayNoteMock.mockResolvedValue('long walk')
      const page = CalendarPage({ searchParams: Promise.resolve({}) })
      await vi.waitFor(() => expect(getDayNoteMock).toHaveBeenCalledWith('2026-12-07'))
      landEvents([WALK])
      render(await page)
      expect(promptProps()).toMatchObject({ note: 'long walk' })
    })

    // A checked-in day never shows the card, so its note is never needed.
    it('reads no note once the day is checked in', async () => {
      getUserEventsMock.mockResolvedValue([WALK])
      getDayReflectionMock.mockResolvedValue({
        dayLabel: 'Monday, December 7',
        date: '2026-12-07',
        rating: 4,
        events: [reflectionEvent('walk', { answer: 'did', checkedIn: true })],
      })
      render(await CalendarPage({ searchParams: Promise.resolve({}) }))
      expect(getDayNoteMock).not.toHaveBeenCalled()
      expect(promptProps()).toMatchObject({ checkedIn: true, note: null })
    })

    // A card with a blank note field could save over the note it failed to show.
    it('renders the page without the card, and logs, when the note read fails', async () => {
      const failure = new Error('db down')
      getUserEventsMock.mockResolvedValue([WALK])
      getDayReflectionMock.mockResolvedValue({
        dayLabel: 'Monday, December 7',
        date: '2026-12-07',
        rating: 4,
        events: [reflectionEvent('walk')],
      })
      getDayNoteMock.mockRejectedValue(failure)
      render(await CalendarPage({ searchParams: Promise.resolve({}) }))
      expect(screen.getByTestId('calendar-client')).toBeInTheDocument()
      expect(screen.queryByTestId('check-in-prompt')).not.toBeInTheDocument()
      expect(logger.error).toHaveBeenCalledWith({ error: failure }, 'calendar day note read failed')
    })

    it('reads the day only after the sweeps, like the events', async () => {
      await CalendarPage({ searchParams: Promise.resolve({}) })
      const generateOrder = safeGenerateEventsMock.mock.invocationCallOrder[0]!
      expect(getDayReflectionMock.mock.invocationCallOrder[0]).toBeGreaterThan(generateOrder)
    })

    it('marks the day checked in once an answerable event is saved', async () => {
      getUserEventsMock.mockResolvedValue([WALK])
      getDayReflectionMock.mockResolvedValue({
        dayLabel: 'Monday, December 7',
        events: [reflectionEvent('walk', { answer: 'did', checkedIn: true })],
      })
      render(await CalendarPage({ searchParams: Promise.resolve({}) }))
      expect(promptProps()).toMatchObject({ checkedIn: true })
    })

    it('renders no card without a day to answer', async () => {
      render(await CalendarPage({ searchParams: Promise.resolve({}) }))
      expect(screen.queryByTestId('check-in-prompt')).not.toBeInTheDocument()
    })

    it('renders no card when a session check-in answers every event of the day', async () => {
      getUserEventsMock.mockResolvedValue([GYM])
      getDayReflectionMock.mockResolvedValue({
        dayLabel: 'Monday, December 7',
        events: [reflectionEvent('gym', { sessionCheckIn: true })],
      })
      render(await CalendarPage({ searchParams: Promise.resolve({}) }))
      expect(screen.queryByTestId('check-in-prompt')).not.toBeInTheDocument()
    })

    it('reads no day during the first run', async () => {
      getPendingFirstRunMock.mockResolvedValueOnce({
        name: 'Maya',
        username: 'maya_4821',
        image: null,
        bio: null,
        canRename: true,
      })
      await CalendarPage({ searchParams: Promise.resolve({}) })
      expect(getDayReflectionMock).not.toHaveBeenCalled()
    })
  })

  // cybond-specs#16: a new user with no events sees the first run instead of
  // an empty calendar; it carries its own h1.
  describe('first run', () => {
    const PROFILE = {
      name: 'Maya',
      username: 'maya_4821',
      image: null,
      bio: null,
      canRename: true,
    }

    function firstRunProps(): Record<string, unknown> {
      return JSON.parse(screen.getByTestId('first-run').getAttribute('data-props')!)
    }

    it('renders the first run instead of the calendar, without sweeping or reading events', async () => {
      getPendingFirstRunMock.mockResolvedValueOnce(PROFILE)
      render(await CalendarPage({ searchParams: Promise.resolve({}) }))
      expect(screen.queryByTestId('calendar-client')).not.toBeInTheDocument()
      expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Welcome to Cybond')
      expect(getUserEventsMock).not.toHaveBeenCalled()
      expect(safeGenerateEventsMock).not.toHaveBeenCalled()
      expect(getCalendarConnectionMock).toHaveBeenCalledWith('user-1')
    })

    it.each([
      ['reconnect_needed', 1],
      ['connected', 0],
      ['not_connected', 0],
    ] as const)('asks for a reconnect only when Google needs one (%s)', async (status, notices) => {
      getPendingFirstRunMock.mockResolvedValueOnce(PROFILE)
      getCalendarConnectionMock.mockResolvedValueOnce(status)
      render(await CalendarPage({ searchParams: Promise.resolve({}) }))
      expect(
        screen.queryAllByText(/^Cybond no longer has access to Google Calendar\./),
      ).toHaveLength(notices)
    })

    it.each([
      ['connected', 0],
      ['reconnect_needed', 1],
    ] as const)(
      'asks for an Outlook reconnect beside Google’s own notice (Google %s)',
      async (google, googleNotices) => {
        getPendingFirstRunMock.mockResolvedValueOnce(PROFILE)
        getCalendarConnectionMock.mockResolvedValueOnce(google)
        getOutlookConnectionMock.mockResolvedValueOnce('reconnect_needed')
        render(await CalendarPage({ searchParams: Promise.resolve({}) }))
        expect(
          screen.getAllByText(/^Cybond no longer has access to Outlook Calendar\./),
        ).toHaveLength(1)
        expect(
          screen.queryAllByText(/^Cybond no longer has access to Google Calendar\./),
        ).toHaveLength(googleNotices)
      },
    )

    it('passes the default hours and settings when there is no prefs row', async () => {
      getPendingFirstRunMock.mockResolvedValueOnce(PROFILE)
      render(await CalendarPage({ searchParams: Promise.resolve({}) }))
      expect(firstRunProps()).toEqual({
        profile: PROFILE,
        wakeMinutes: 420,
        sleepMinutes: 1380,
        use24h: false,
        calendarConnected: false,
        defaultVisibility: 'private',
        shareDetailsByDefault: false,
        hasTokens: false,
        signupDeal: null,
      })
    })

    it('passes the active signup deal to the first run (cybond-specs#21)', async () => {
      getPendingFirstRunMock.mockResolvedValueOnce(PROFILE)
      getActiveSignupDealMock.mockResolvedValueOnce({ label: 'Launch week', tokens: 50 })
      render(await CalendarPage({ searchParams: Promise.resolve({}) }))
      expect(firstRunProps()).toMatchObject({ signupDeal: { label: 'Launch week', tokens: 50 } })
    })

    it('reads no signup deal when the calendar shows instead', async () => {
      render(await CalendarPage({ searchParams: Promise.resolve({}) }))
      expect(getActiveSignupDealMock).not.toHaveBeenCalled()
    })

    // A new user starts with no tokens, and Cy needs them: the start step
    // offers Ask Cy only when the session user's balance is above zero.
    it('reads the session user’s token balance and says whether any are left', async () => {
      getPendingFirstRunMock.mockResolvedValueOnce(PROFILE)
      getTokenBalanceMock.mockResolvedValueOnce(1)
      render(await CalendarPage({ searchParams: Promise.resolve({}) }))
      expect(getTokenBalanceMock).toHaveBeenCalledWith('user-1')
      expect(firstRunProps()).toMatchObject({ hasTokens: true })
    })

    it('says no tokens are left at a zero balance', async () => {
      getPendingFirstRunMock.mockResolvedValueOnce(PROFILE)
      getTokenBalanceMock.mockResolvedValueOnce(0)
      render(await CalendarPage({ searchParams: Promise.resolve({}) }))
      expect(firstRunProps()).toMatchObject({ hasTokens: false })
    })

    it('passes the saved hours, clock, sharing defaults and a connected calendar', async () => {
      getPendingFirstRunMock.mockResolvedValueOnce(PROFILE)
      getCalendarPrefsMock.mockResolvedValueOnce({
        workingHoursStart: 360,
        workingHoursEnd: 1320,
        use24h: true,
        defaultVisibility: 'friends',
        shareDetailsByDefault: true,
      })
      getCalendarConnectionMock.mockResolvedValueOnce('connected')
      render(await CalendarPage({ searchParams: Promise.resolve({}) }))
      expect(firstRunProps()).toMatchObject({
        wakeMinutes: 360,
        sleepMinutes: 1320,
        use24h: true,
        calendarConnected: true,
        defaultVisibility: 'friends',
        shareDetailsByDefault: true,
      })
    })

    it('shows the calendar once the first run is done', async () => {
      render(await CalendarPage({ searchParams: Promise.resolve({}) }))
      expect(screen.queryByTestId('first-run')).not.toBeInTheDocument()
      expect(screen.getByTestId('calendar-client')).toBeInTheDocument()
      expect(getTokenBalanceMock).not.toHaveBeenCalled()
    })
  })
})
