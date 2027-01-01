import { render, screen, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { eventRowDb, seriesRowDb } from '../../../../tests/mocks/events-table-fixtures'
import type { EventTableData } from '@/server/queries/event-table'
import { DEFAULT_EVENTS_VIEW, type EventsView, type SeriesOpen } from '@/lib/events-view'
import { useEventTemplates } from '@/components/events/event-templates-context'
import EventsPage from './page'

const authMock = vi.fn()
const getEventTableMock = vi.fn()
const getSeriesByIdForUserMock = vi.fn()
const sweepOrder: string[] = []
const getCalendarPrefsMock = vi.fn()
const getViewerTimeZoneMock = vi.fn()
const getSeriesEventsMock = vi.fn()
const getMyTemplatesMock = vi.fn()
const getMyGearNamesMock = vi.fn()
const logErrorMock = vi.hoisted(() => vi.fn())

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>()
  return {
    ...actual,
    ViewTransition: ({
      children,
      enter,
      default: defaultTransition,
    }: {
      readonly children: React.ReactNode
      readonly enter?: string
      readonly default?: string
    }) => (
      <div data-testid="view-transition" data-enter={enter} data-default={defaultTransition}>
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
vi.mock('@/server/queries/event-table', () => ({
  getEventTable: (view: EventsView, now: Date, timeZone: string) => {
    sweepOrder.push('read')
    return getEventTableMock(view, now, timeZone)
  },
}))
vi.mock('@/server/queries/event-templates', () => ({ getMyTemplates: () => getMyTemplatesMock() }))
vi.mock('@/server/queries/gear', () => ({ getMyGearNames: () => getMyGearNamesMock() }))
vi.mock('@/lib/logger', () => ({ logger: { error: logErrorMock } }))
vi.mock('@/server/actions/event-templates', () => ({
  saveEventAsTemplate: saveEventAsTemplateMock,
}))
vi.mock('@/server/queries/series-events', () => ({
  getSeriesEvents: (open: SeriesOpen, now: Date) => getSeriesEventsMock(open, now),
}))
vi.mock('@/components/events/series-events-panel', () => ({
  SeriesEventsPanel: (props: Record<string, unknown>) => (
    <div data-testid="series-panel" data-props={JSON.stringify(props)} />
  ),
}))
vi.mock('@/server/queries/series', () => ({
  getSeriesByIdForUser: (userId: string, id: string) => getSeriesByIdForUserMock(userId, id),
}))
vi.mock('@/server/actions/event-ttl', () => ({
  safeDeleteExpiredEvents: async () => void sweepOrder.push('ttl'),
}))
vi.mock('@/server/actions/event-generation', () => ({
  safeGenerateEvents: async () => void sweepOrder.push('generate'),
}))
vi.mock('@/server/queries/calendar-prefs', () => ({
  getCalendarPrefs: () => getCalendarPrefsMock(),
}))
vi.mock('@/server/viewer-zone', () => ({ getViewerTimeZone: () => getViewerTimeZoneMock() }))
const getGoalLabelsBySeriesMock = vi.fn()
vi.mock('@/server/queries/goals', () => ({
  getGoalLabelsBySeries: () => getGoalLabelsBySeriesMock(),
}))

// The merges still undoable (cybond-specs#57), read for the listed series.
const getUndoableMergesMock = vi.hoisted(() => vi.fn())
vi.mock('@/server/queries/series-merges', () => ({ getUndoableMerges: getUndoableMergesMock }))
vi.mock('@/components/events/merge-series', () => ({
  MergeSeriesButton: (props: Record<string, unknown>) => (
    <button data-props={JSON.stringify(props)}>Merge series</button>
  ),
}))

// What "Add to series" offers (cybond-specs#46) goes to its provider as read.
const getAddChoicesMock = vi.hoisted(() => vi.fn())
vi.mock('@/server/queries/series-added', () => ({ getAddChoices: getAddChoicesMock }))
vi.mock('@/components/events/add-to-series', () => ({
  AddToSeriesProvider: ({
    children,
    ...props
  }: Record<string, unknown> & { readonly children: React.ReactNode }) => (
    <>
      <div data-testid="add-to-series" data-props={JSON.stringify(props)} />
      {children}
    </>
  ),
  AddToSeriesButton: () => <button>Add to series</button>,
}))

vi.mock('@/components/events/new-event-button', () => ({
  NewEventButton: (props: Record<string, unknown>) => (
    <button data-props={JSON.stringify(props)}>New event</button>
  ),
}))
// The "a Google change overwrites your edit" flag (#444): the reader is mocked,
// and the real row builders turn its sets into one boolean per row.
const importedTargetsMock = vi.hoisted(() => vi.fn())
const saveEventAsTemplateMock = vi.hoisted(() => vi.fn())
vi.mock('@/server/google-import/links', () => ({ importedTargets: importedTargetsMock }))

vi.mock('@/components/events/events-toolbar', () => ({
  EventsToolbar: ({ view }: { view: EventsView }) => (
    <div data-testid="toolbar" data-view={JSON.stringify(view)} />
  ),
}))
interface MockRow {
  readonly kind: string
  readonly series?: { readonly title: string; readonly imported?: boolean }
  readonly event?: { readonly title: string; readonly imported?: boolean }
  readonly goals?: readonly { readonly title: string }[]
  readonly undoMergeId?: string | null
  readonly undoClosed?: boolean
}
function Templates(): React.JSX.Element {
  const { myTemplates, saveEventAsTemplate } = useEventTemplates()
  return (
    <p data-testid="templates" data-saves={String(saveEventAsTemplate === saveEventAsTemplateMock)}>
      {myTemplates?.map((template) => template.name).join(', ')}
      <span data-testid="template-rows">{JSON.stringify(myTemplates)}</span>
    </p>
  )
}
vi.mock('@/components/events/events-list', () => ({
  EventsList: ({
    groups,
    view,
    openSeries,
    ...rest
  }: {
    groups: Readonly<Record<string, { rows: readonly MockRow[]; count: number }>>
    view: EventsView
    openSeries?: { seriesId: string; panel: React.ReactNode }
  }) => (
    <div data-testid="list" data-view={JSON.stringify(view)} data-rest={JSON.stringify(rest)}>
      <Templates />
      {openSeries !== undefined && (
        <div data-testid="open-series" data-id={openSeries.seriesId}>
          {openSeries.panel}
        </div>
      )}
      {Object.entries(groups).map(([key, group]) => (
        <section key={key} data-testid={`group-${key}`} data-count={group.count}>
          {group.rows.map((row) => (
            <p
              key={row.series?.title ?? row.event?.title}
              data-imported={String(row.series?.imported ?? row.event?.imported)}
            >
              {`${row.kind}: ${row.series?.title ?? row.event?.title}`}
              {row.goals !== undefined && ` (for ${row.goals.map((g) => g.title).join(', ')})`}
              {row.undoMergeId != null && ` (undo ${row.undoMergeId})`}
              {row.undoClosed === true && ' (undo closed)'}
            </p>
          ))}
        </section>
      ))}
    </div>
  ),
}))
vi.mock('@/components/events/edit-series-deep-link', async () => {
  const { useState } = await import('react')
  return {
    EditSeriesDeepLink: function EditSeriesDeepLinkMock({
      series,
    }: {
      series: { id: string; title: string; imported?: boolean }
    }) {
      // Mount-time state, as the real dialog's seed and open flag are (#610).
      const [mountedId] = useState(series.id)
      return (
        <div
          data-testid="deep-link"
          data-id={series.id}
          data-mounted-id={mountedId}
          data-imported={String(series.imported)}
        >{`Editing ${series.title}`}</div>
      )
    },
  }
})
vi.mock('@/components/ads/member-ad', () => ({ MemberAd: () => <div data-testid="member-ad" /> }))
vi.mock('@/lib/ui', () => ({
  StaggerReveal: ({ children, className }: { children: React.ReactNode; className?: string }) => (
    <div data-testid="stagger-reveal" className={className}>
      {children}
    </div>
  ),
}))

const VALID_UUID = '11111111-1111-4111-8111-111111111111'

const EMPTY_GROUP = { entries: [], count: 0 } as const

function table(patch: Partial<EventTableData> = {}): EventTableData {
  return {
    upcoming: { entries: [{ kind: 'event', event: eventRowDb({ title: 'Dentist' }) }], count: 1 },
    recurring: {
      entries: [
        {
          kind: 'series',
          series: seriesRowDb({ title: 'Morning run' }),
          nextStart: null,
          nextAllDayEnd: null,
        },
      ],
      count: 1,
    },
    past: EMPTY_GROUP,
    weekCounts: [],
    sessionCounts: [],
    weekZone: 'UTC',
    ...patch,
  }
}

function groupText(group: string): string[] {
  return within(screen.getByTestId(`group-${group}`))
    .queryAllByText(/: /)
    .map((row) => row.textContent ?? '')
}

type Params = Record<string, string | string[]>

async function renderPage(searchParams: Params = {}): Promise<ReturnType<typeof render>> {
  return render(await EventsPage({ searchParams: Promise.resolve(searchParams) }))
}

function dataOf(testId: string, attr: string): Record<string, unknown> {
  return JSON.parse(screen.getByTestId(testId).getAttribute(attr) ?? '{}') as Record<
    string,
    unknown
  >
}

beforeEach(() => {
  sweepOrder.length = 0
  authMock.mockReset().mockResolvedValue({ user: { id: 'user-1' } })
  getEventTableMock.mockReset().mockResolvedValue(table())
  getSeriesByIdForUserMock.mockReset().mockResolvedValue(null)
  getCalendarPrefsMock.mockReset().mockResolvedValue(null)
  getViewerTimeZoneMock.mockReset().mockResolvedValue('UTC')
  getSeriesEventsMock.mockReset().mockResolvedValue(null)
  getMyTemplatesMock.mockReset().mockResolvedValue([])
  getMyGearNamesMock.mockReset().mockResolvedValue([])
  logErrorMock.mockReset()
  getGoalLabelsBySeriesMock.mockReset().mockResolvedValue({})
  getUndoableMergesMock.mockReset().mockResolvedValue(new Map())
  getAddChoicesMock.mockReset().mockResolvedValue({ events: [], series: [] })
  importedTargetsMock.mockReset().mockResolvedValue({
    eventIds: new Set(),
    keptEventIds: new Set(),
    seriesIds: new Set(),
    unfixedSeriesIds: new Set(),
  })
})

// #444: only a boolean per row crosses to the client.
describe('EventsPage: imported from Google', () => {
  const MS_PER_DAY = 86_400_000
  const TOMORROW = new Date(Date.now() + MS_PER_DAY)

  function importedRows(): Record<string, string | undefined> {
    const rows = within(screen.getByTestId('list')).getAllByText(/: /)
    return Object.fromEntries(rows.map((row) => [row.textContent, row.dataset.imported]))
  }

  it("reads the session user's import links, by the id auth() gave", async () => {
    await renderPage()
    expect(importedTargetsMock).toHaveBeenCalledExactlyOnceWith('user-1', expect.any(Date))
  })

  it('marks the imported series and the upcoming linked one-off, and no other row', async () => {
    importedTargetsMock.mockResolvedValue({
      eventIds: new Set(['evt-g', 'evt-g-past']),
      keptEventIds: new Set(),
      seriesIds: new Set(['ser-g']),
      unfixedSeriesIds: new Set(['ser-g']),
    })
    getEventTableMock.mockResolvedValue(
      table({
        upcoming: {
          entries: [
            {
              kind: 'event',
              event: eventRowDb({ id: 'evt-g', title: 'Review', startAt: TOMORROW }),
            },
            {
              kind: 'event',
              event: eventRowDb({ id: 'evt-own', title: 'Dentist', startAt: TOMORROW }),
            },
          ],
          count: 2,
        },
        recurring: {
          entries: [
            {
              kind: 'series',
              series: seriesRowDb({ id: 'ser-g', title: 'Standup' }),
              nextStart: null,
              nextAllDayEnd: null,
            },
            {
              kind: 'series',
              series: seriesRowDb({ id: 'ser-own', title: 'Morning run' }),
              nextStart: null,
              nextAllDayEnd: null,
            },
          ],
          count: 2,
        },
        past: {
          entries: [
            {
              kind: 'event',
              event: eventRowDb({
                id: 'evt-g-past',
                title: 'Kickoff',
                startAt: new Date(Date.now() - MS_PER_DAY),
              }),
            },
          ],
          count: 1,
        },
      }),
    )
    await renderPage()
    expect(importedRows()).toEqual({
      'event: Review': 'true',
      'event: Dentist': 'false',
      'series: Standup (for )': 'true',
      'series: Morning run (for )': 'false',
      'event: Kickoff': 'false',
    })
  })

  it('marks the ?edit= deep link of an imported series', async () => {
    importedTargetsMock.mockResolvedValue({
      eventIds: new Set(),
      keptEventIds: new Set(),
      seriesIds: new Set([VALID_UUID]),
      unfixedSeriesIds: new Set([VALID_UUID]),
    })
    getSeriesByIdForUserMock.mockResolvedValue(seriesRowDb({ id: VALID_UUID, title: 'Standup' }))
    await renderPage({ edit: VALID_UUID })
    expect(screen.getByTestId('deep-link')).toHaveAttribute('data-imported', 'true')
  })

  it('leaves the ?edit= deep link of the person’s own series unmarked', async () => {
    getSeriesByIdForUserMock.mockResolvedValue(seriesRowDb({ id: VALID_UUID, title: 'Run' }))
    await renderPage({ edit: VALID_UUID })
    expect(screen.getByTestId('deep-link')).toHaveAttribute('data-imported', 'false')
  })
})

describe('EventsPage', () => {
  it('redirects to /login when signed out', async () => {
    authMock.mockResolvedValue(null)
    await expect(EventsPage({ searchParams: Promise.resolve({}) })).rejects.toThrow('REDIRECT')
    const { redirect } = await import('next/navigation')
    expect(redirect).toHaveBeenLastCalledWith('/login?callbackUrl=%2Fevents')
  })

  it('sweeps TTL, then generation, then reads the table', async () => {
    await renderPage()
    expect(sweepOrder).toEqual(['ttl', 'generate', 'read'])
  })

  it('reads the view the URL asks for in the viewer zone, and hands it to the toolbar', async () => {
    getViewerTimeZoneMock.mockResolvedValue('America/Chicago')
    await renderPage({ q: 'run', type: 'repeating', past: '1', sort: 'when', page: '2' })
    const [view, now, timeZone] = getEventTableMock.mock.calls[0] as [EventsView, Date, string]
    expect(view).toEqual({
      q: 'run',
      type: 'repeating',
      tracking: 'all',
      sort: 'date',
      past: true,
      open: null,
    })
    expect(now).toBeInstanceOf(Date)
    expect(timeZone).toBe('America/Chicago')
    expect(dataOf('toolbar', 'data-view')).toEqual(view)
    expect(dataOf('list', 'data-view')).toEqual(view)
    // The list prints its times in the same zone (#208).
    expect(dataOf('list', 'data-rest')).toMatchObject({ timeZone: 'America/Chicago' })
  })

  it('gives the list its three groups, rows in order, with their counts', async () => {
    getEventTableMock.mockResolvedValue(
      table({
        upcoming: {
          entries: [
            { kind: 'event', event: eventRowDb({ id: 'evt-a', title: 'Dentist' }) },
            { kind: 'event', event: eventRowDb({ id: 'evt-b', title: 'Haircut' }) },
          ],
          count: 250,
        },
        past: {
          entries: [{ kind: 'event', event: eventRowDb({ id: 'evt-c', title: 'Kickoff' }) }],
          count: 4,
        },
      }),
    )
    await renderPage({ past: '1' })
    expect(groupText('upcoming')).toEqual(['event: Dentist', 'event: Haircut'])
    expect(groupText('recurring')).toEqual(['series: Morning run (for )'])
    expect(groupText('past')).toEqual(['event: Kickoff'])
    expect(
      ['upcoming', 'recurring', 'past'].map((group) =>
        screen.getByTestId(`group-${group}`).getAttribute('data-count'),
      ),
    ).toEqual(['250', '1', '4'])
    expect(dataOf('list', 'data-rest')).toEqual({
      use24h: false,
      shareDetailsByDefault: false,
      timeZone: 'UTC',
    })
  })

  it('labels each series row with the goals it works toward', async () => {
    getGoalLabelsBySeriesMock.mockResolvedValue({
      'ser-1': [{ id: 'goal-1', title: 'Run a marathon' }],
    })
    await renderPage()
    expect(within(screen.getByTestId('list')).getByText(/^series:/)).toHaveTextContent(
      'series: Morning run (for Run a marathon)',
    )
  })

  it('offers the recurring series to merge, with the time format the person reads', async () => {
    getCalendarPrefsMock.mockResolvedValue({ use24h: true })
    getEventTableMock.mockResolvedValue(
      table({
        recurring: {
          entries: [
            {
              kind: 'series',
              series: seriesRowDb({ id: 'ser-1', title: 'Gym push' }),
              nextStart: null,
              nextAllDayEnd: null,
            },
            {
              kind: 'series',
              series: seriesRowDb({
                id: 'ser-2',
                title: 'Gym pull',
                timeZone: 'America/Los_Angeles',
              }),
              nextStart: null,
              nextAllDayEnd: null,
            },
          ],
          count: 2,
        },
      }),
    )
    await renderPage()
    const button = screen.getByRole('button', { name: 'Merge series' })
    expect(JSON.parse(button.getAttribute('data-props') ?? '{}')).toMatchObject({
      series: [
        { series: { id: 'ser-1', title: 'Gym push', startMinutes: 420 }, zoneNote: null },
        { series: { id: 'ser-2', title: 'Gym pull' }, zoneNote: 'Los Angeles time' },
      ],
      use24h: true,
    })
  })

  it('hands "Add to series" its choices, beside the header button and the list', async () => {
    getViewerTimeZoneMock.mockResolvedValue('Asia/Tokyo')
    const choices = {
      events: [{ id: 'evt-1', title: 'Dentist', startAt: new Date('2026-03-06T09:00:00.000Z') }],
      series: [{ id: 'ser-1', title: 'Gym push', hasTarget: false }],
    }
    getAddChoicesMock.mockResolvedValue(choices)
    await renderPage()

    expect(getAddChoicesMock).toHaveBeenCalledExactlyOnceWith(expect.any(Date))
    expect(dataOf('add-to-series', 'data-props')).toEqual(
      JSON.parse(JSON.stringify({ choices, use24h: false, timeZone: 'Asia/Tokyo' })),
    )
    expect(screen.getByRole('button', { name: 'Add to series' })).toBeInTheDocument()
    expect(screen.getByTestId('list')).toBeInTheDocument()
  })

  it("reads the listed series' undoable merges and marks their rows", async () => {
    getUndoableMergesMock.mockImplementation(async (_ids: unknown, closed: Set<string>) => {
      closed.add('ser-old')
      return new Map([['ser-1', 'merge-1']])
    })
    getEventTableMock.mockResolvedValue(
      table({
        past: {
          entries: [
            {
              kind: 'series',
              series: seriesRowDb({ id: 'ser-old', title: 'Swim' }),
              nextStart: null,
              nextAllDayEnd: null,
            },
            { kind: 'event', event: eventRowDb({ id: 'evt-old', title: 'Checkup' }) },
          ],
          count: 2,
        },
      }),
    )
    await renderPage()
    expect(getUndoableMergesMock).toHaveBeenCalledExactlyOnceWith(
      ['ser-1', 'ser-old'],
      expect.any(Set),
    )
    expect(groupText('recurring')).toEqual(['series: Morning run (for ) (undo merge-1)'])
    expect(groupText('past')).toEqual(['series: Swim (for ) (undo closed)', 'event: Checkup'])
  })

  it('hands the New event button the waking hours of each day', async () => {
    await renderPage()

    const props = screen.getByRole('button', { name: 'New event' }).getAttribute('data-props')
    expect(JSON.parse(props!).dayWindows).toEqual(Array(7).fill({ wake: 7, sleep: 23 }))
  })

  it('threads the calendar prefs to the list and the New event button', async () => {
    getCalendarPrefsMock.mockResolvedValue({
      use24h: true,
      shareDetailsByDefault: true,
      defaultVisibility: 'friends',
    })
    await renderPage()
    expect(dataOf('list', 'data-rest')).toEqual({
      use24h: true,
      shareDetailsByDefault: true,
      timeZone: 'UTC',
    })
    const button = screen.getByRole('button', { name: 'New event' })
    expect(JSON.parse(button.getAttribute('data-props') ?? '{}')).toEqual({
      use24h: true,
      defaultVisibility: 'friends',
      shareDetailsByDefault: true,
      dayWindows: expect.any(Array),
      myTemplates: [],
      view: DEFAULT_EVENTS_VIEW,
    })
  })

  it('hands the New event button the view shown and my templates', async () => {
    getMyTemplatesMock.mockResolvedValue([{ name: 'Leg day', needs: [] }])
    await renderPage({ type: 'repeating' })

    const button = screen.getByRole('button', { name: 'New event' })
    const props = JSON.parse(button.getAttribute('data-props') ?? '{}')
    expect(props.view).toMatchObject({ type: 'repeating' })
    expect(props.myTemplates).toEqual([{ name: 'Leg day' }])
  })

  it('defaults visibility to private with no prefs row', async () => {
    await renderPage()
    const button = screen.getByRole('button', { name: 'New event' })
    expect(JSON.parse(button.getAttribute('data-props') ?? '{}')).toMatchObject({
      defaultVisibility: 'private',
    })
  })

  // #799: a one-off opened here has what the calendar's editor has.
  it('hands the person’s templates, and saving one, to the editors in the list', async () => {
    getMyTemplatesMock.mockResolvedValue([
      { name: 'Leg day', needs: [] },
      { name: 'Errands', needs: [] },
    ])
    await renderPage()
    expect(screen.getByTestId('templates')).toHaveTextContent('Leg day, Errands')
    expect(screen.getByTestId('templates')).toHaveAttribute('data-saves', 'true')
  })

  describe('gear on My templates', () => {
    const NEEDY = { id: 't1', name: 'Leg day', needs: ['Bench', 'Desk'] }

    async function rows(): Promise<unknown> {
      await renderPage()
      return JSON.parse(screen.getByTestId('template-rows').textContent!)
    }

    it('hands down only what is missing, never the gear list or what is owned', async () => {
      getMyTemplatesMock.mockResolvedValue([NEEDY, { id: 't2', name: 'Read', needs: [] }])
      getMyGearNamesMock.mockResolvedValue(['Desk', 'Kettle'])
      expect(await rows()).toEqual([
        { id: 't1', name: 'Leg day', missingGear: ['Bench'] },
        { id: 't2', name: 'Read' },
      ])
      expect(document.body.innerHTML).not.toContain('Kettle')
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
      expect(logErrorMock).toHaveBeenCalledWith({ error }, 'events gear read failed')
    })
  })

  it('is headed "Events"', async () => {
    await renderPage()
    const heading = screen.getByRole('heading', { level: 1, name: 'Events' })
    // Where focus goes when nothing nearer is left (`focusOrHeading`).
    expect(heading).toHaveAttribute('id', 'events-heading')
    expect(heading).toHaveAttribute('tabindex', '-1')
  })

  it('hides the toolbar while there is nothing at all to search', async () => {
    getEventTableMock.mockResolvedValue(
      table({ upcoming: EMPTY_GROUP, recurring: EMPTY_GROUP, past: EMPTY_GROUP }),
    )
    await renderPage()
    expect(screen.queryByTestId('toolbar')).toBeNull()
    expect(screen.getByTestId('list')).toBeInTheDocument()
  })

  it('keeps the toolbar when only Past holds events', async () => {
    getEventTableMock.mockResolvedValue(
      table({ upcoming: EMPTY_GROUP, recurring: EMPTY_GROUP, past: { entries: [], count: 3 } }),
    )
    await renderPage()
    expect(screen.getByTestId('toolbar')).toBeInTheDocument()
  })

  it('keeps the toolbar when a search or filter found nothing', async () => {
    getEventTableMock.mockResolvedValue(
      table({ upcoming: EMPTY_GROUP, recurring: EMPTY_GROUP, past: EMPTY_GROUP }),
    )
    await renderPage({ q: 'zzz' })
    expect(screen.getByTestId('toolbar')).toBeInTheDocument()
  })

  it('opens ?edit= on a series the user owns, looked up by the session user', async () => {
    getSeriesByIdForUserMock.mockResolvedValue(seriesRowDb({ id: VALID_UUID, title: 'Swim' }))
    await renderPage({ edit: VALID_UUID })
    expect(getSeriesByIdForUserMock).toHaveBeenCalledWith('user-1', VALID_UUID)
    expect(screen.getByTestId('deep-link')).toHaveAttribute('data-id', VALID_UUID)
  })

  it('remounts the ?edit= dialog when the link moves to another series', async () => {
    const OTHER_UUID = '22222222-2222-4222-8222-222222222222'
    getSeriesByIdForUserMock.mockResolvedValueOnce(seriesRowDb({ id: VALID_UUID, title: 'Swim' }))
    const { rerender } = await renderPage({ edit: VALID_UUID })
    getSeriesByIdForUserMock.mockResolvedValueOnce(seriesRowDb({ id: OTHER_UUID, title: 'Run' }))
    rerender(await EventsPage({ searchParams: Promise.resolve({ edit: OTHER_UUID }) }))
    expect(screen.getByTestId('deep-link')).toHaveAttribute('data-mounted-id', OTHER_UUID)
  })

  it('ignores ?edit= naming no series of theirs', async () => {
    await renderPage({ edit: VALID_UUID })
    expect(screen.queryByTestId('deep-link')).toBeNull()
  })

  it('ignores a non-uuid or repeated ?edit= without a lookup', async () => {
    await renderPage({ edit: 'not-a-uuid' })
    await renderPage({ edit: [VALID_UUID, VALID_UUID] })
    expect(getSeriesByIdForUserMock).not.toHaveBeenCalled()
    expect(screen.queryByTestId('deep-link')).toBeNull()
  })

  describe("?open=: a series' own events (cybond-specs#57)", () => {
    const seriesEvents = {
      seriesId: VALID_UUID,
      title: 'Swim',
      upcoming: { count: 0, events: [] },
      past: { count: 0, events: [] },
    }

    it('reads nothing more without it', async () => {
      await renderPage()
      expect(getSeriesEventsMock).not.toHaveBeenCalled()
      expect(screen.queryByTestId('open-series')).toBeNull()
    })

    it("hands the list the panel of a series the user owns, read at the table's now", async () => {
      getSeriesEventsMock.mockResolvedValue(seriesEvents)
      getCalendarPrefsMock.mockResolvedValue({ use24h: true })
      getViewerTimeZoneMock.mockResolvedValue('America/Chicago')
      await renderPage({ q: 'swim', open: VALID_UUID, openPast: '25' })

      const open = { seriesId: VALID_UUID, upcoming: 5, past: 25 }
      const [view, tableNow] = getEventTableMock.mock.calls[0] as [EventsView, Date]
      expect(getSeriesEventsMock).toHaveBeenCalledWith(open, tableNow)
      expect(screen.getByTestId('open-series')).toHaveAttribute('data-id', VALID_UUID)
      expect(dataOf('series-panel', 'data-props')).toEqual({
        data: seriesEvents,
        view: { ...view, q: 'swim', open },
        use24h: true,
        timeZone: 'America/Chicago',
        now: tableNow.toISOString(),
      })
    })

    it('shows nothing for a series that is not theirs', async () => {
      await renderPage({ open: VALID_UUID })
      expect(getSeriesEventsMock).toHaveBeenCalledTimes(1)
      expect(screen.queryByTestId('open-series')).toBeNull()
      expect(screen.queryByTestId('series-panel')).toBeNull()
    })

    it('ignores a non-uuid or repeated ?open= without a read', async () => {
      await renderPage({ open: 'not-a-uuid' })
      await renderPage({ open: [VALID_UUID, VALID_UUID] })
      expect(getSeriesEventsMock).not.toHaveBeenCalled()
    })
  })

  it('wraps the page in a reveal ViewTransition with a StaggerReveal container', async () => {
    await renderPage()
    const viewTransition = screen.getByTestId('view-transition')
    expect(viewTransition).toHaveAttribute('data-enter', 'reveal-enter')
    expect(viewTransition).toHaveAttribute('data-default', 'none')
    expect(within(viewTransition).getByTestId('stagger-reveal')).toHaveClass(
      'mx-auto',
      'max-w-5xl',
      'space-y-6',
    )
  })

  it('ends the page with the member ad, outside the stagger', async () => {
    const { container } = await renderPage()
    const ad = screen.getByTestId('member-ad')
    expect(screen.getByTestId('stagger-reveal')).not.toContainElement(ad)
    expect(container.lastElementChild).toBe(ad)
  })
})
