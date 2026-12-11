import { render, screen, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { eventRowDb, seriesRowDb } from '../../../../tests/mocks/events-table-fixtures'
import type { EventTableData } from '@/server/queries/event-table'
import type { EventsView } from '@/lib/events-view'
import EventsPage from './page'

const authMock = vi.fn()
const getEventTableMock = vi.fn()
const getSeriesByIdForUserMock = vi.fn()
const sweepOrder: string[] = []
const getCalendarPrefsMock = vi.fn()
const getViewerTimeZoneMock = vi.fn()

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
  getEventTable: (view: EventsView, now: Date) => {
    sweepOrder.push('read')
    return getEventTableMock(view, now)
  },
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

vi.mock('@/components/habits/new-habit-button', () => ({
  NewHabitButton: (props: Record<string, unknown>) => (
    <button data-props={JSON.stringify(props)}>New habit</button>
  ),
}))
// The "a Google change overwrites your edit" flag (#444): the reader is mocked,
// and the real row builders turn its sets into one boolean per row.
const importedTargetsMock = vi.hoisted(() => vi.fn())
vi.mock('@/server/google-import/links', () => ({ importedTargets: importedTargetsMock }))

vi.mock('@/components/events/events-toolbar', () => ({
  EventsToolbar: ({ view }: { view: EventsView }) => (
    <div data-testid="toolbar" data-view={JSON.stringify(view)} />
  ),
}))
vi.mock('@/components/events/events-table', () => ({
  EventsTable: ({
    rows,
    view,
    ...rest
  }: {
    rows: readonly {
      kind: string
      series?: { title: string; imported?: boolean }
      event?: { title: string; imported?: boolean }
      goals?: readonly { title: string }[]
    }[]
    view: EventsView
  }) => (
    <div data-testid="table" data-view={JSON.stringify(view)} data-rest={JSON.stringify(rest)}>
      {rows.map((row) => (
        <p
          key={row.series?.title ?? row.event?.title}
          data-imported={String(row.series?.imported ?? row.event?.imported)}
        >
          {`${row.kind}: ${row.series?.title ?? row.event?.title}`}
          {row.goals !== undefined && ` (for ${row.goals.map((g) => g.title).join(', ')})`}
        </p>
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

function table(patch: Partial<EventTableData> = {}): EventTableData {
  return {
    entries: [
      { kind: 'series', series: seriesRowDb({ title: 'Morning run' }) },
      { kind: 'event', event: eventRowDb({ title: 'Dentist' }) },
    ],
    occurrences: [],
    total: 2,
    page: 1,
    pageCount: 1,
    ...patch,
  }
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
  getGoalLabelsBySeriesMock.mockReset().mockResolvedValue({})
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
    const rows = within(screen.getByTestId('table')).getAllByText(/: /)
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
        entries: [
          { kind: 'series', series: seriesRowDb({ id: 'ser-g', title: 'Standup' }) },
          { kind: 'series', series: seriesRowDb({ id: 'ser-own', title: 'Morning run' }) },
          {
            kind: 'event',
            event: eventRowDb({ id: 'evt-g', title: 'Review', startAt: TOMORROW }),
          },
          {
            kind: 'event',
            event: eventRowDb({ id: 'evt-own', title: 'Dentist', startAt: TOMORROW }),
          },
          {
            kind: 'event',
            event: eventRowDb({
              id: 'evt-g-past',
              title: 'Kickoff',
              startAt: new Date(Date.now() - MS_PER_DAY),
            }),
          },
        ],
      }),
    )
    await renderPage()
    expect(importedRows()).toEqual({
      'series: Standup (for )': 'true',
      'series: Morning run (for )': 'false',
      'event: Review': 'true',
      'event: Dentist': 'false',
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
  })

  it('sweeps TTL, then generation, then reads the table', async () => {
    await renderPage()
    expect(sweepOrder).toEqual(['ttl', 'generate', 'read'])
  })

  it('reads the page the URL asks for, and hands that view to the toolbar', async () => {
    await renderPage({ q: 'run', type: 'repeating', sort: 'when', dir: 'desc', page: '2' })
    const [view, now] = getEventTableMock.mock.calls[0] as [EventsView, Date]
    expect(view).toEqual({
      q: 'run',
      type: 'repeating',
      tracking: 'all',
      sort: 'when',
      dir: 'desc',
      page: 2,
    })
    expect(now).toBeInstanceOf(Date)
    expect(dataOf('toolbar', 'data-view')).toMatchObject({ q: 'run', sort: 'when' })
  })

  it("gives the table the page's rows in order, the clamped page and the counts", async () => {
    getEventTableMock.mockResolvedValue(table({ total: 45, page: 3, pageCount: 3 }))
    await renderPage({ page: '9' })
    const rows = within(screen.getByTestId('table')).getAllByText(/: /)
    expect(rows.map((row) => row.textContent)).toEqual([
      'series: Morning run (for )',
      'event: Dentist',
    ])
    expect(dataOf('table', 'data-view')).toMatchObject({ page: 3 })
    expect(dataOf('table', 'data-rest')).toEqual({
      total: 45,
      page: 3,
      pageCount: 3,
      use24h: false,
      shareDetailsByDefault: false,
    })
  })

  it('labels each series row with the goals it works toward', async () => {
    getGoalLabelsBySeriesMock.mockResolvedValue({
      'ser-1': [{ id: 'goal-1', title: 'Run a marathon' }],
    })
    await renderPage()
    expect(within(screen.getByTestId('table')).getByText(/^series:/)).toHaveTextContent(
      'series: Morning run (for Run a marathon)',
    )
  })

  it('threads the calendar prefs to the table and the New habit button', async () => {
    getCalendarPrefsMock.mockResolvedValue({
      use24h: true,
      shareDetailsByDefault: true,
      defaultVisibility: 'friends',
    })
    await renderPage()
    expect(dataOf('table', 'data-rest')).toMatchObject({
      use24h: true,
      shareDetailsByDefault: true,
    })
    const button = screen.getByRole('button', { name: 'New habit' })
    expect(JSON.parse(button.getAttribute('data-props') ?? '{}')).toEqual({
      use24h: true,
      defaultVisibility: 'friends',
      shareDetailsByDefault: true,
    })
  })

  it('defaults visibility to private with no prefs row', async () => {
    await renderPage()
    const button = screen.getByRole('button', { name: 'New habit' })
    expect(JSON.parse(button.getAttribute('data-props') ?? '{}')).toMatchObject({
      defaultVisibility: 'private',
    })
  })

  it('is headed "Events"', async () => {
    await renderPage()
    expect(screen.getByRole('heading', { level: 1, name: 'Events' })).toBeInTheDocument()
  })

  it('hides the toolbar while there is nothing at all to search', async () => {
    getEventTableMock.mockResolvedValue(table({ entries: [], total: 0 }))
    await renderPage()
    expect(screen.queryByTestId('toolbar')).toBeNull()
    expect(screen.getByTestId('table')).toBeInTheDocument()
  })

  it('keeps the toolbar when a search or filter found nothing', async () => {
    getEventTableMock.mockResolvedValue(table({ entries: [], total: 0 }))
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
