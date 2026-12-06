import { render, screen, within } from '@testing-library/react'
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import HabitsPage from './page'

const authMock = vi.fn()
const getUserEventsMock = vi.fn()
const getStandaloneEventsMock = vi.fn()
const getSeriesForUserMock = vi.fn()
const safeDeleteExpiredEventsMock = vi.fn()
const safeGenerateEventsMock = vi.fn()
const getCalendarPrefsMock = vi.fn()
const getViewerTimeZoneMock = vi.fn()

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
  getStandaloneEvents: () => getStandaloneEventsMock(),
}))

vi.mock('@/server/queries/series', () => ({
  getSeriesForUser: (userId: string) => getSeriesForUserMock(userId),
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

vi.mock('@/server/viewer-zone', () => ({
  getViewerTimeZone: () => getViewerTimeZoneMock(),
}))

vi.mock('@/components/habits/new-habit-button', () => ({
  NewHabitButton: ({
    use24h,
    defaultVisibility,
    shareDetailsByDefault,
  }: {
    use24h?: boolean
    defaultVisibility?: string
    shareDetailsByDefault?: boolean
  }) => (
    <div
      data-testid="new-habit-button"
      data-use24h={String(use24h)}
      data-default-visibility={defaultVisibility ?? ''}
      data-share-details-by-default={String(shareDetailsByDefault)}
    />
  ),
}))

interface MockHabitRow {
  readonly series: {
    id: string
    title: string
    tracked: boolean
    weeklyTarget: number | null
    locationVisible: boolean
    descriptionVisible: boolean
    details: readonly unknown[]
    remindMinutesBefore: number | null
  }
  readonly completedThisWeek: number
  readonly weeklyTarget: number | null
  readonly nextEventIso: string | null
}

vi.mock('@/components/habits/habit-list', () => ({
  HabitList: ({
    items,
    use24h,
    initialEditId,
    shareDetailsByDefault,
  }: {
    items: MockHabitRow[]
    use24h?: boolean
    initialEditId?: string | null
    shareDetailsByDefault?: boolean
  }) => (
    <div
      data-testid="habit-list"
      data-use24h={String(use24h)}
      data-initial-edit-id={initialEditId ?? ''}
      data-share-details-by-default={String(shareDetailsByDefault)}
    >
      {items.map((row) => {
        const source = row.series
        return (
          <div
            key={source.id}
            data-testid="habit-row"
            data-id={source.id}
            data-tracked={String(source.tracked)}
            data-weekly-target={String(row.weeklyTarget)}
            data-completed={String(row.completedThisWeek)}
            data-next-event={row.nextEventIso ?? ''}
            data-details={JSON.stringify(source.details)}
            data-location-visible={String(source.locationVisible)}
            data-description-visible={String(source.descriptionVisible)}
            data-remind={String(source.remindMinutesBefore)}
          >
            <span>{source.title}</span>
          </div>
        )
      })}
    </div>
  ),
  OneOffEventList: ({
    items,
    use24h,
    shareDetailsByDefault,
  }: {
    items: {
      id: string
      title: string
      status: string
      locationVisible: boolean
      descriptionVisible: boolean
      details: readonly unknown[]
      remindMinutesBefore: number | null
    }[]
    use24h?: boolean
    shareDetailsByDefault?: boolean
  }) => (
    <div
      data-testid="one-off-list"
      data-use24h={String(use24h)}
      data-share-details-by-default={String(shareDetailsByDefault)}
    >
      {items.map((row) => (
        <div
          key={row.id}
          data-testid="one-off-row"
          data-event-id={row.id}
          data-status={row.status}
          data-details={JSON.stringify(row.details)}
          data-location-visible={String(row.locationVisible)}
          data-description-visible={String(row.descriptionVisible)}
          data-remind={String(row.remindMinutesBefore)}
        >
          <span>{row.title}</span>
        </div>
      ))}
    </div>
  ),
  SeriesList: ({
    items,
    use24h,
    shareDetailsByDefault,
  }: {
    items: {
      id: string
      title: string
      nextOccurrenceIso: string | null
      locationVisible: boolean
      descriptionVisible: boolean
      details: readonly unknown[]
      remindMinutesBefore: number | null
    }[]
    use24h?: boolean
    shareDetailsByDefault?: boolean
  }) => (
    <div
      data-testid="series-list"
      data-use24h={String(use24h)}
      data-share-details-by-default={String(shareDetailsByDefault)}
    >
      {items.map((row) => (
        <div
          key={row.id}
          data-testid="series-row"
          data-series-id={row.id}
          data-next-occurrence={row.nextOccurrenceIso ?? ''}
          data-details={JSON.stringify(row.details)}
          data-location-visible={String(row.locationVisible)}
          data-description-visible={String(row.descriptionVisible)}
          data-remind={String(row.remindMinutesBefore)}
        >
          <span>{row.title}</span>
        </div>
      ))}
    </div>
  ),
}))

vi.mock('@/components/habits/show-all-events-switch', () => ({
  ShowAllEventsSwitch: ({ checked }: { checked: boolean }) => (
    <div data-testid="show-all-switch" data-checked={String(checked)} />
  ),
}))

vi.mock('@/lib/report-error', () => ({ reportMessage: vi.fn() }))
import { reportMessage } from '@/lib/report-error'

vi.mock('@/components/chat/open-chat-button', () => ({
  OpenChatButton: ({ label }: { label: string }) => <button>{label}</button>,
}))

vi.mock('@/components/ads/member-ad', () => ({
  MemberAd: () => <div data-testid="member-ad" />,
}))

vi.mock('@/lib/ui', () => ({
  EmptyState: ({ message }: { message: string }) => <p>{message}</p>,
  StaggerReveal: ({
    children,
    className,
  }: {
    readonly children: React.ReactNode
    readonly className?: string
  }) => (
    <div data-testid="stagger-reveal" className={className}>
      {children}
    </div>
  ),
}))

type EventOverrides = Partial<ReturnType<typeof makeEventBase>>

function makeEventBase() {
  return {
    id: 'evt-1',
    userId: 'user-1',
    seriesId: null as string | null,
    title: 'Run session',
    description: null,
    location: null,
    startAt: new Date('2026-06-22T13:00:00.000Z') as Date | null,
    endAt: new Date('2026-06-22T14:00:00.000Z') as Date | null,
    allDay: false,
    status: 'pending' as 'pending' | 'completed',
    fixed: false,
    color: null,
    visibility: 'private' as const,
    locationVisible: false,
    descriptionVisible: false,
    tracked: false,
    weeklyTarget: null as number | null,
    details: [],
    remindMinutesBefore: null as number | null,
    reminderSentAt: null as Date | null,
    createdAt: new Date('2026-06-01T00:00:00.000Z'),
    updatedAt: new Date('2026-06-01T00:00:00.000Z'),
  }
}

function makeEvent(over: EventOverrides = {}) {
  return { ...makeEventBase(), ...over }
}

type SeriesOverrides = Partial<ReturnType<typeof makeSeriesBase>>

function makeSeriesBase() {
  return {
    id: 'series-1',
    userId: 'user-1',
    title: 'Stretch',
    description: null,
    location: null,
    color: null,
    visibility: 'private' as const,
    locationVisible: false,
    descriptionVisible: false,
    tracked: true,
    weeklyTarget: 3 as number | null,
    details: [],
    remindMinutesBefore: null as number | null,
    freq: 'weekly' as 'daily' | 'weekly' | 'monthly' | 'yearly',
    weekdays: [1, 3, 5] as readonly number[] | null,
    dayOfMonth: null,
    nthOrdinal: null,
    nthWeekday: null,
    month: null,
    startMinutes: 540,
    durationMin: 30,
    timeZone: null,
    until: null as Date | null,
    generatedThrough: null,
    createdAt: new Date('2026-06-01T00:00:00.000Z'),
    updatedAt: new Date('2026-06-01T00:00:00.000Z'),
  }
}

function makeSeries(over: SeriesOverrides = {}) {
  return { ...makeSeriesBase(), ...over }
}

function makeSession() {
  return { user: { id: 'user-1' } }
}

const VALID_UUID = '11111111-1111-4111-8111-111111111111'

async function renderPage(searchParams: { edit?: string; all?: string } = {}) {
  return render(await HabitsPage({ searchParams: Promise.resolve(searchParams) }))
}

describe('HabitsPage', () => {
  beforeEach(() => {
    authMock.mockReset().mockResolvedValue(makeSession())
    getUserEventsMock.mockReset().mockResolvedValue([])
    getStandaloneEventsMock.mockReset().mockResolvedValue([])
    safeDeleteExpiredEventsMock.mockReset().mockResolvedValue(undefined)
    safeGenerateEventsMock.mockReset().mockResolvedValue(undefined)
    getCalendarPrefsMock.mockReset().mockResolvedValue(null)
    getSeriesForUserMock.mockReset().mockResolvedValue([])
    getViewerTimeZoneMock.mockReset().mockResolvedValue('UTC')
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('redirects to /login when unauthenticated', async () => {
    authMock.mockResolvedValue(null)
    await expect(HabitsPage({ searchParams: Promise.resolve({}) })).rejects.toThrow('REDIRECT')
  })

  it('sweeps TTL then generation before reading events and series', async () => {
    await renderPage()
    const ttl = safeDeleteExpiredEventsMock.mock.invocationCallOrder[0]!
    const gen = safeGenerateEventsMock.mock.invocationCallOrder[0]!
    expect(ttl).toBeLessThan(gen)
    expect(gen).toBeLessThan(getUserEventsMock.mock.invocationCallOrder[0]!)
    expect(gen).toBeLessThan(getSeriesForUserMock.mock.invocationCallOrder[0]!)
  })

  it('calls getSeriesForUser with the session-derived user id', async () => {
    await renderPage()
    expect(getSeriesForUserMock).toHaveBeenCalledWith('user-1')
  })

  it('lists one habit row per tracked series — a tracked standalone event is not a habit', async () => {
    getSeriesForUserMock.mockResolvedValue([
      makeSeries({ id: 's-run', title: 'Run' }),
      makeSeries({ id: 's-sync', title: 'Team sync', tracked: false, weeklyTarget: null }),
    ])
    getUserEventsMock.mockResolvedValue([
      makeEvent({ id: 'e-hike', title: 'Hike', tracked: true, weeklyTarget: 1 }),
      makeEvent({ id: 'e-dentist', title: 'Dentist' }),
      makeEvent({ id: 'occ', title: 'Run', seriesId: 's-run', tracked: true }),
    ])

    await renderPage()

    const rows = screen.getAllByTestId('habit-row')
    expect(rows.map((r) => r.dataset.id)).toEqual(['s-run'])
  })

  it("computes each habit's this-week fit and next event", async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-06-24T12:00:00.000Z')) // a Wednesday
    getSeriesForUserMock.mockResolvedValue([makeSeries({ id: 's-run', weeklyTarget: 3 })])
    getUserEventsMock.mockResolvedValue([
      makeEvent({
        id: 'o1',
        seriesId: 's-run',
        status: 'completed',
        startAt: new Date('2026-06-22T13:00:00.000Z'),
      }),
      makeEvent({ id: 'o2', seriesId: 's-run', startAt: new Date('2026-06-26T13:00:00.000Z') }),
      makeEvent({ id: 'o3', seriesId: 's-run', startAt: new Date('2026-06-29T13:00:00.000Z') }),
    ])

    await renderPage()

    const row = screen.getByTestId('habit-row')
    expect(row).toHaveAttribute('data-completed', '1')
    expect(row).toHaveAttribute('data-weekly-target', '3')
    expect(row).toHaveAttribute('data-next-event', '2026-06-26T13:00:00.000Z')
  })

  // #85: "This week" is the viewer's week (tz cookie), not the server's UTC one.
  it("counts this week in the viewer's zone, not the server's", async () => {
    vi.useFakeTimers()
    // Sunday 2026-06-28 01:00 in Tokyo; still Saturday 2026-06-27 in UTC.
    vi.setSystemTime(new Date('2026-06-27T16:00:00.000Z'))
    getSeriesForUserMock.mockResolvedValue([makeSeries({ id: 's-run', weeklyTarget: 3 })])
    getUserEventsMock.mockResolvedValue([
      // Saturday 2026-06-27 23:30 in Tokyo: last Tokyo week, this UTC week.
      makeEvent({
        id: 'o1',
        seriesId: 's-run',
        status: 'completed',
        startAt: new Date('2026-06-27T14:30:00.000Z'),
      }),
    ])

    getViewerTimeZoneMock.mockResolvedValue('Asia/Tokyo')
    const tokyo = await renderPage()
    expect(screen.getByTestId('habit-row')).toHaveAttribute('data-completed', '0')
    tokyo.unmount()

    getViewerTimeZoneMock.mockResolvedValue('UTC')
    await renderPage()
    expect(screen.getByTestId('habit-row')).toHaveAttribute('data-completed', '1')
  })

  it('shows the empty state with a chat entry point when there are no habits', async () => {
    await renderPage()
    // The assistant is named Cy everywhere, never "the AI".
    expect(screen.getByText('No habits yet')).toBeInTheDocument()
    expect(screen.getByText('Add one or ask Cy to plan your week.')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Plan with Cy' })).toBeInTheDocument()
    expect(screen.queryByTestId('habit-list')).not.toBeInTheDocument()
  })

  it('renders a Habits heading and the New habit button with prefs threaded', async () => {
    getCalendarPrefsMock.mockResolvedValue({ use24h: true, defaultVisibility: 'friends' })
    await renderPage()
    expect(screen.getByRole('heading', { name: 'Habits', level: 1 })).toBeInTheDocument()
    const button = screen.getByTestId('new-habit-button')
    expect(button).toHaveAttribute('data-use24h', 'true')
    expect(button).toHaveAttribute('data-default-visibility', 'friends')
  })

  // cybond-specs#8: the account's shareDetailsByDefault seeds every dialog on
  // the page, and each row carries its own location/description Shared flags.
  it('threads shareDetailsByDefault to the New habit button and every table', async () => {
    getCalendarPrefsMock.mockResolvedValue({ use24h: false, shareDetailsByDefault: true })
    getSeriesForUserMock.mockResolvedValue([
      makeSeries(),
      makeSeries({ id: 'series-2', tracked: false }),
    ])
    getStandaloneEventsMock.mockResolvedValue([makeEvent()])
    await renderPage({ all: '1' })
    for (const id of ['new-habit-button', 'habit-list', 'one-off-list', 'series-list']) {
      expect(screen.getByTestId(id)).toHaveAttribute('data-share-details-by-default', 'true')
    }
  })

  it('defaults shareDetailsByDefault to false with no prefs row', async () => {
    await renderPage()
    expect(screen.getByTestId('new-habit-button')).toHaveAttribute(
      'data-share-details-by-default',
      'false',
    )
  })

  it('carries each row’s location and description Shared flags', async () => {
    getSeriesForUserMock.mockResolvedValue([
      makeSeries({ locationVisible: true, descriptionVisible: false }),
      makeSeries({
        id: 'series-2',
        tracked: false,
        locationVisible: false,
        descriptionVisible: true,
      }),
    ])
    getStandaloneEventsMock.mockResolvedValue([
      makeEvent({ locationVisible: true, descriptionVisible: true }),
    ])
    await renderPage({ all: '1' })
    const habit = screen.getByTestId('habit-row')
    expect(habit).toHaveAttribute('data-location-visible', 'true')
    expect(habit).toHaveAttribute('data-description-visible', 'false')
    const series = screen.getByTestId('series-row')
    expect(series).toHaveAttribute('data-location-visible', 'false')
    expect(series).toHaveAttribute('data-description-visible', 'true')
    const oneOff = screen.getByTestId('one-off-row')
    expect(oneOff).toHaveAttribute('data-location-visible', 'true')
    expect(oneOff).toHaveAttribute('data-description-visible', 'true')
  })

  // cybond-specs#5: each row's lead time seeds its edit dialog's Remind me.
  it('carries each row’s reminder lead time', async () => {
    getSeriesForUserMock.mockResolvedValue([
      makeSeries({ remindMinutesBefore: 10 }),
      makeSeries({ id: 'series-2', tracked: false, remindMinutesBefore: null }),
    ])
    getStandaloneEventsMock.mockResolvedValue([makeEvent({ remindMinutesBefore: 0 })])
    await renderPage({ all: '1' })
    expect(screen.getByTestId('habit-row')).toHaveAttribute('data-remind', '10')
    expect(screen.getByTestId('series-row')).toHaveAttribute('data-remind', 'null')
    expect(screen.getByTestId('one-off-row')).toHaveAttribute('data-remind', '0')
  })

  it('defaults use24h to false and visibility to private with no prefs row', async () => {
    getSeriesForUserMock.mockResolvedValue([makeSeries()])
    await renderPage()
    expect(screen.getByTestId('habit-list')).toHaveAttribute('data-use24h', 'false')
    expect(screen.getByTestId('new-habit-button')).toHaveAttribute(
      'data-default-visibility',
      'private',
    )
  })

  it('passes a ?edit uuid naming one of the user’s tracked series as initialEditId', async () => {
    getSeriesForUserMock.mockResolvedValue([makeSeries({ id: VALID_UUID })])
    await renderPage({ edit: VALID_UUID })
    expect(screen.getByTestId('habit-list')).toHaveAttribute('data-initial-edit-id', VALID_UUID)
  })

  it('ignores a non-uuid ?edit value', async () => {
    getSeriesForUserMock.mockResolvedValue([makeSeries({ id: VALID_UUID })])
    await renderPage({ edit: 'not-a-uuid' })
    expect(screen.getByTestId('habit-list')).toHaveAttribute('data-initial-edit-id', '')
  })

  it('ignores a ?edit uuid the user does not own, or that names an untracked series', async () => {
    getSeriesForUserMock.mockResolvedValue([
      makeSeries({ id: 'other' }),
      makeSeries({ id: VALID_UUID, tracked: false }),
    ])
    await renderPage({ edit: VALID_UUID })
    expect(screen.getByTestId('habit-list')).toHaveAttribute('data-initial-edit-id', '')
  })

  it('lists untracked series under "Repeating events" with their next occurrence', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-06-24T12:00:00.000Z'))
    getSeriesForUserMock.mockResolvedValue([
      makeSeries({ id: 's-sync', title: 'Team sync', tracked: false }),
      makeSeries({ id: 's-run', title: 'Run' }),
    ])
    getUserEventsMock.mockResolvedValue([
      makeEvent({ id: 'a', seriesId: 's-sync', startAt: new Date('2026-06-30T13:00:00.000Z') }),
      makeEvent({ id: 'b', seriesId: 's-sync', startAt: new Date('2026-06-25T13:00:00.000Z') }),
    ])

    await renderPage({ all: '1' })

    expect(screen.getByRole('heading', { name: 'Repeating events' })).toBeInTheDocument()
    const rows = screen.getAllByTestId('series-row')
    expect(rows).toHaveLength(1)
    expect(rows[0]).toHaveAttribute('data-series-id', 's-sync')
    expect(rows[0]).toHaveAttribute('data-next-occurrence', '2026-06-25T13:00:00.000Z')
  })

  it('omits "Repeating events" when every series is tracked', async () => {
    getSeriesForUserMock.mockResolvedValue([makeSeries()])
    await renderPage({ all: '1' })
    expect(screen.queryByTestId('series-list')).not.toBeInTheDocument()
  })

  it('renders the one-off section from getStandaloneEvents, past events included', async () => {
    getStandaloneEventsMock.mockResolvedValue([
      makeEvent({ id: 'past', title: 'Old dentist', startAt: new Date('2020-01-01T10:00:00Z') }),
      makeEvent({ id: 'done', title: 'Done thing', status: 'completed' }),
    ])
    await renderPage({ all: '1' })
    expect(screen.getByRole('heading', { name: 'One-off events' })).toBeInTheDocument()
    expect(screen.getAllByTestId('one-off-row').map((r) => r.dataset.eventId)).toEqual([
      'past',
      'done',
    ])
  })

  it('threads validated details to every row; an invalid list is reported and reads as empty', async () => {
    vi.mocked(reportMessage).mockClear()
    const note = { id: 'n1', kind: 'note', text: 'Bring ID' }
    const link = { id: 'l1', kind: 'link', label: 'Video', url: 'https://v.example.com' }
    getSeriesForUserMock.mockResolvedValue([
      makeSeries({ id: 's-habit', details: [link] as never }),
      makeSeries({ id: 's-plain', tracked: false, details: [{ kind: 'bogus' }] as never }),
    ])
    getStandaloneEventsMock.mockResolvedValue([makeEvent({ id: 'one', details: [note] as never })])

    await renderPage({ all: '1' })

    expect(JSON.parse(screen.getByTestId('habit-row').dataset.details!)).toEqual([
      { ...link, shared: false },
    ])
    expect(JSON.parse(screen.getByTestId('series-row').dataset.details!)).toEqual([])
    expect(JSON.parse(screen.getByTestId('one-off-row').dataset.details!)).toEqual([
      { ...note, shared: false },
    ])
    expect(reportMessage).toHaveBeenCalledWith('Invalid details on series; ignoring them')
  })

  it('omits the one-off section when there are no one-off events', async () => {
    await renderPage({ all: '1' })
    expect(screen.queryByTestId('one-off-list')).not.toBeInTheDocument()
  })

  it('threads use24h into every list', async () => {
    getCalendarPrefsMock.mockResolvedValue({ use24h: true, defaultVisibility: 'private' })
    getSeriesForUserMock.mockResolvedValue([makeSeries(), makeSeries({ id: 's2', tracked: false })])
    getStandaloneEventsMock.mockResolvedValue([makeEvent()])
    await renderPage({ all: '1' })
    for (const id of ['habit-list', 'series-list', 'one-off-list']) {
      expect(screen.getByTestId(id)).toHaveAttribute('data-use24h', 'true')
    }
  })

  // Owner ruling (track 1b): habits only by default, one inline switch in the
  // header row shows every event, and the other events are not even read.
  it('lists habits only by default: no other sections, standalone events not read', async () => {
    getSeriesForUserMock.mockResolvedValue([makeSeries(), makeSeries({ id: 's2', tracked: false })])
    getStandaloneEventsMock.mockResolvedValue([makeEvent()])
    await renderPage()
    expect(screen.getByTestId('habit-list')).toBeInTheDocument()
    expect(screen.queryByTestId('series-list')).not.toBeInTheDocument()
    expect(screen.queryByTestId('one-off-list')).not.toBeInTheDocument()
    expect(getStandaloneEventsMock).not.toHaveBeenCalled()
    expect(screen.getByTestId('show-all-switch')).toHaveAttribute('data-checked', 'false')
  })

  it('puts the switch in the header row, between the heading and New habit', async () => {
    await renderPage()
    const row = screen.getByRole('heading', { name: 'Habits', level: 1 }).parentElement!
    const children = [...row.children]
    expect(children.map((c) => c.getAttribute('data-testid') ?? c.tagName)).toEqual([
      'H1',
      'show-all-switch',
      'new-habit-button',
    ])
  })

  it('?all=1 turns the switch on and shows every section', async () => {
    getSeriesForUserMock.mockResolvedValue([makeSeries(), makeSeries({ id: 's2', tracked: false })])
    getStandaloneEventsMock.mockResolvedValue([makeEvent()])
    await renderPage({ all: '1' })
    expect(screen.getByTestId('show-all-switch')).toHaveAttribute('data-checked', 'true')
    expect(screen.getByTestId('series-list')).toBeInTheDocument()
    expect(screen.getByTestId('one-off-list')).toBeInTheDocument()
  })

  it('?all=1 with no other events says so in one line', async () => {
    getSeriesForUserMock.mockResolvedValue([makeSeries()])
    await renderPage({ all: '1' })
    expect(screen.getByText('No repeating or one-off events.')).toBeInTheDocument()
  })

  it('?all=1 omits the line when there are other events', async () => {
    getStandaloneEventsMock.mockResolvedValue([makeEvent()])
    await renderPage({ all: '1' })
    expect(screen.queryByText('No repeating or one-off events.')).not.toBeInTheDocument()
  })

  it('wraps the page in a reveal ViewTransition with a StaggerReveal container', async () => {
    await renderPage({ all: '1' })
    const viewTransition = screen.getByTestId('view-transition')
    expect(viewTransition).toHaveAttribute('data-enter', 'reveal-enter')
    expect(viewTransition).toHaveAttribute('data-default', 'none')
    const staggerReveal = screen.getByTestId('stagger-reveal')
    // Track 1b scale: 24px between sections, never the old 40px.
    expect(staggerReveal).toHaveClass('mx-auto', 'max-w-5xl', 'space-y-6')
    expect(staggerReveal).not.toHaveClass('space-y-10')
    expect(within(viewTransition).getByTestId('stagger-reveal')).toBe(staggerReveal)
  })

  // #129: the ad unit ends the page, outside the stagger, so a member who sees
  // no ad gets no empty stagger box (and no space-y gap) in its place.
  it('ends the page with the member ad, outside the stagger', async () => {
    const { container } = await renderPage()
    const ad = screen.getByTestId('member-ad')
    expect(screen.getByTestId('stagger-reveal')).not.toContainElement(ad)
    expect(container.lastElementChild).toBe(ad)
  })
})
