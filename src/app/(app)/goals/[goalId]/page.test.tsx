import { render, screen, within } from '@testing-library/react'
import { axe } from 'jest-axe'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { DoneEventOption, OwnerGoalDetail } from '@/server/queries/goals'
import GoalPage from './page'

const getGoalMock = vi.hoisted(() => vi.fn())
const getDoneEventOptionsMock = vi.hoisted(() =>
  vi.fn<(targetDate: string) => Promise<DoneEventOption[]>>(async () => [
    {
      id: '77777777-7777-4777-8777-777777777777',
      title: 'Time trial',
      // 03:00 UTC on Mar 7 is still Mar 6 in Denver.
      startAt: new Date('2027-03-07T03:00:00Z'),
      endAt: null,
      allDay: false,
    },
  ]),
)

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>()
  return {
    ...actual,
    ViewTransition: ({ children }: { readonly children: React.ReactNode }) => <>{children}</>,
  }
})
vi.mock('next/navigation', () => ({
  notFound: vi.fn(() => {
    throw new Error('NOT_FOUND')
  }),
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }),
}))
vi.mock('@/server/queries/goals', () => ({
  getGoal: (id: string) => getGoalMock(id),
  getDoneEventOptions: (targetDate: string) => getDoneEventOptionsMock(targetDate),
  getLinkableSeries: async () => [
    { id: '44444444-4444-4444-8444-444444444444', title: 'Run' },
    { id: '55555555-5555-4555-8555-555555555555', title: 'Swim' },
  ],
}))
vi.mock('@/server/viewer-zone', () => ({ getViewerTimeZone: async () => 'America/Denver' }))
vi.mock('@/server/actions/events', () => ({ createEvent: vi.fn() }))
vi.mock('@/server/actions/series', () => ({ createSeries: vi.fn() }))
vi.mock('@/server/actions/goal-links', () => ({ linkSeries: vi.fn(), unlinkSeries: vi.fn() }))
vi.mock('@/server/actions/goals', () => ({
  archiveGoal: vi.fn(),
  deleteGoal: vi.fn(),
  setGoalDoneEvent: vi.fn(),
  setGoalShareLevel: vi.fn(),
}))
vi.mock('@/server/actions/measures', () => ({
  logMeasureEntry: vi.fn(),
  deleteMeasureEntry: vi.fn(),
}))
// The real StaggerReveal animates (motion), which happy-dom cancels after the test.
vi.mock('@/lib/ui', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/ui')>()),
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

const GOAL_ID = '11111111-1111-4111-8111-111111111111'
const MEASURE_ID = '33333333-3333-4333-8333-333333333333'

function detail(archivedAt: Date | null = null): OwnerGoalDetail {
  return {
    today: '2027-02-18',
    prefs: { massUnit: 'kg', distanceUnit: 'mi' },
    goal: {
      id: GOAL_ID,
      title: 'Run more',
      startedOn: '2027-02-14',
      targetDate: null,
      kind: 'ongoing',
      shareLevel: 'private',
      doneEvent: null,
      archivedAt,
      links: [],
      targets: [
        {
          id: 't1',
          goalId: GOAL_ID,
          measureId: MEASURE_ID,
          position: 0,
          label: 'Weekly running',
          kind: 'above',
          window: 'week',
          aggregation: 'sum',
          comparator: null,
          value: 30,
          valueHi: null,
          baseline: null,
          startsOn: null,
          dueOn: null,
        },
      ],
    },
    measures: [
      {
        id: MEASURE_ID,
        name: 'Distance',
        dimension: 'distance',
        freeUnit: null,
        entries: [
          {
            id: 'e1',
            value: 18,
            localDate: '2027-02-16',
            occurredAt: new Date('2027-02-16T12:00:00Z'),
            createdAt: new Date('2027-02-16T12:00:00Z'),
            source: 'manual',
            note: null,
          },
        ],
      },
    ],
  }
}

const EVENT_ID = '66666666-6666-4666-8666-666666666666'

function milestoneDetail(completed: boolean): OwnerGoalDetail {
  const base = detail()
  return {
    ...base,
    goal: {
      ...base.goal,
      kind: 'milestone',
      targetDate: '2027-04-11',
      doneEvent: {
        id: EVENT_ID,
        title: 'Marathon',
        startAt: new Date('2027-04-11T07:00:00Z'),
        endAt: null,
        allDay: false,
        completed,
      },
    },
  }
}

async function renderPage(): Promise<ReturnType<typeof render>> {
  return render(<main>{await GoalPage({ params: Promise.resolve({ goalId: GOAL_ID }) })}</main>)
}

beforeEach(() => {
  getGoalMock.mockReset()
  getGoalMock.mockResolvedValue(detail())
  getDoneEventOptionsMock.mockClear()
})

describe('GoalPage', () => {
  it('is not found for a goal the caller cannot read', async () => {
    getGoalMock.mockResolvedValue(null)
    await expect(GoalPage({ params: Promise.resolve({ goalId: 'nope' }) })).rejects.toThrow(
      'NOT_FOUND',
    )
    expect(getGoalMock).toHaveBeenCalledWith('nope')
  })

  it('breaks a long unbroken measure name anywhere', async () => {
    await renderPage()
    expect(screen.getByRole('heading', { level: 2, name: 'Distance' })).toHaveClass('wrap-anywhere')
  })

  it('heads the page with the goal, its derived status and a way back', async () => {
    await renderPage()
    expect(getGoalMock).toHaveBeenCalledWith(GOAL_ID)
    expect(screen.getByRole('heading', { level: 1, name: 'Run more' })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Goals' })).toHaveAttribute('href', '/goals')
    expect(screen.getByRole('progressbar', { name: 'Run more progress' })).toHaveAttribute(
      'aria-valuenow',
      '60',
    )
    expect(screen.getByRole('button', { name: 'Archive' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Delete' })).toBeInTheDocument()
    expect(screen.queryByText('Archived')).not.toBeInTheDocument()
  })

  it('makes the way back a 44px target with a focus ring', async () => {
    await renderPage()
    expect(screen.getByRole('link', { name: 'Goals' })).toHaveClass(
      'min-h-11',
      'focus-visible:ring-ring',
      'focus-visible:ring-2',
    )
  })

  it('links an active goal to its edit page, and an archived one nowhere', async () => {
    const { unmount } = await renderPage()
    expect(screen.getByRole('link', { name: 'Edit' })).toHaveAttribute(
      'href',
      `/goals/${GOAL_ID}/edit`,
    )
    unmount()
    getGoalMock.mockResolvedValue(detail(new Date('2027-02-17T12:00:00Z')))
    await renderPage()
    expect(screen.queryByRole('link', { name: 'Edit' })).not.toBeInTheDocument()
  })

  it('gives the title a line of its own when the actions cannot sit beside it', async () => {
    await renderPage()
    // flex-basis is what lets the actions wrap under the title instead of crushing it.
    const head = screen.getByRole('heading', { level: 1 }).parentElement as HTMLElement
    expect(head).toHaveClass('min-w-0', 'flex-1', 'basis-64')
    expect(head.parentElement).toHaveClass('flex', 'flex-wrap')
  })

  it('heads a goal of limits only with its status word and no percent or bar (#238)', async () => {
    const base = detail()
    const [weekly] = base.goal.targets
    // A running total of at most 30 mi: 18 used is on track, and a held limit is not progress.
    const cap = {
      ...weekly!,
      kind: 'reach' as const,
      window: 'entry' as const,
      comparator: 'lte' as const,
    }
    getGoalMock.mockResolvedValue({ ...base, goal: { ...base.goal, targets: [cap] } })
    await renderPage()
    const head = screen.getByRole('heading', { level: 1 }).parentElement as HTMLElement
    expect(within(head).getByText('On track')).toBeInTheDocument()
    expect(head).not.toHaveTextContent('%')
    expect(screen.queryByRole('progressbar', { name: 'Run more progress' })).not.toBeInTheDocument()
    expect(screen.getByRole('progressbar', { name: 'Weekly running progress' })).toHaveAttribute(
      'aria-valuenow',
      '60',
    )
  })

  it('heads an ongoing goal with its status and no target date', async () => {
    await renderPage()
    const head = within(screen.getByRole('heading', { level: 1 }).parentElement as HTMLElement)
    expect(head.getByText('On track')).toBeInTheDocument()
    expect(screen.queryByText(/^Target date/)).not.toBeInTheDocument()
  })

  it('heads a milestone with its target date and the days left', async () => {
    getGoalMock.mockResolvedValue(milestoneDetail(false))
    await renderPage()
    expect(screen.getByText('Target date: Apr 11, 2027 · 52 days left')).toBeInTheDocument()
    expect(screen.queryByText('Achieved')).not.toBeInTheDocument()
  })

  it('reads "Achieved" once the milestone’s done event is completed', async () => {
    getGoalMock.mockResolvedValue(milestoneDetail(true))
    await renderPage()
    expect(screen.getByText('Achieved')).toBeInTheDocument()
    expect(screen.getByText('Target date: Apr 11, 2027')).toBeInTheDocument()
    expect(screen.getByRole('progressbar', { name: 'Run more progress' })).toHaveAttribute(
      'aria-valuenow',
      '100',
    )
  })

  it('reads "Missed" after the target date when the event was not completed', async () => {
    getGoalMock.mockResolvedValue({ ...milestoneDetail(false), today: '2027-04-12' })
    await renderPage()
    const head = within(screen.getByRole('heading', { level: 1 }).parentElement as HTMLElement)
    expect(head.getByText('Missed')).toBeInTheDocument()
  })

  it('shows a milestone’s done event on its local day, linked to that day, with other events to pick', async () => {
    getGoalMock.mockResolvedValue(milestoneDetail(false))
    await renderPage()
    const done = within(screen.getByRole('region', { name: 'Done event' }))
    expect(done.getByRole('link', { name: 'Marathon' })).toHaveAttribute(
      'href',
      '/calendar?view=day&date=2027-04-11',
    )
    expect(done.getByText('Apr 11, 2027 · Not completed yet')).toBeInTheDocument()
    expect(done.getByRole('option', { name: 'Time trial (Mar 6, 2027)' })).toBeInTheDocument()
    // The events to pick are the ones nearest the milestone's target date (#279).
    expect(getDoneEventOptionsMock).toHaveBeenCalledWith('2027-04-11')
  })

  it('gives an all-day done event made in another zone its own day', async () => {
    const base = milestoneDetail(false)
    // April 11 in New York; the viewer is in Denver.
    const race = {
      startAt: new Date('2027-04-11T04:00:00Z'),
      endAt: new Date('2027-04-12T03:59:00Z'),
      allDay: true,
    }
    getGoalMock.mockResolvedValue({
      ...base,
      goal: { ...base.goal, doneEvent: { ...base.goal.doneEvent!, ...race } },
    })
    getDoneEventOptionsMock.mockResolvedValueOnce([{ id: 'e-2', title: 'Open day', ...race }])
    await renderPage()
    const done = within(screen.getByRole('region', { name: 'Done event' }))
    expect(done.getByRole('link', { name: 'Marathon' })).toHaveAttribute(
      'href',
      '/calendar?view=day&date=2027-04-11',
    )
    expect(done.getByRole('option', { name: 'Open day (Apr 11, 2027)' })).toBeInTheDocument()
  })

  it('offers to add the event on the target date when a milestone has none, or one with no time', async () => {
    const base = milestoneDetail(false)
    getGoalMock.mockResolvedValue({ ...base, goal: { ...base.goal, doneEvent: null } })
    const { unmount } = await renderPage()
    expect(
      screen.getByRole('button', { name: 'Add “Run more” on Apr 11, 2027' }),
    ).toBeInTheDocument()
    unmount()
    getGoalMock.mockResolvedValue({
      ...base,
      goal: { ...base.goal, doneEvent: { ...base.goal.doneEvent!, startAt: null } },
    })
    await renderPage()
    expect(screen.getByRole('link', { name: 'Marathon' })).toHaveAttribute('href', '/calendar')
  })

  it('does not read the events to pick from for an archived milestone (#279)', async () => {
    const base = milestoneDetail(false)
    getGoalMock.mockResolvedValue({
      ...base,
      goal: { ...base.goal, archivedAt: new Date('2027-03-01T12:00:00Z') },
    })
    await renderPage()
    const done = within(screen.getByRole('region', { name: 'Done event' }))
    expect(done.getByRole('link', { name: 'Marathon' })).toHaveAttribute(
      'href',
      '/calendar?view=day&date=2027-04-11',
    )
    expect(getDoneEventOptionsMock).not.toHaveBeenCalled()
  })

  it('has no done event section on an ongoing goal', async () => {
    await renderPage()
    expect(screen.queryByRole('region', { name: 'Done event' })).not.toBeInTheDocument()
  })

  it.each(['dark', 'light'])('has no axe violations as a milestone (%s theme)', async (theme) => {
    document.documentElement.className = theme
    getGoalMock.mockResolvedValue(milestoneDetail(false))
    const { container } = await renderPage()
    expect(await axe(container)).toHaveNoViolations()
  })

  it('shows each target in the owner’s units', async () => {
    await renderPage()
    const card = within(screen.getByRole('article', { name: 'Weekly running' }))
    expect(card.getByText('Weekly total: at least 18.64 mi')).toBeInTheDocument()
    expect(card.getByText('11.18 of 18.64 mi this week')).toBeInTheDocument()
  })

  it('offers a log form and the entry log for each measure', async () => {
    await renderPage()
    const log = within(screen.getByRole('form', { name: 'Log Distance' }))
    expect(log.getByLabelText('Value (mi)')).toBeInTheDocument()
    expect(log.getByLabelText('Date')).toHaveValue('2027-02-18')
    const entries = within(screen.getByRole('list', { name: 'Distance entries' }))
    expect(entries.getByText('11.18 mi')).toBeInTheDocument()
  })

  it("lists the linked habits and offers the unlinked ones with the goal's measures", async () => {
    const base = detail()
    getGoalMock.mockResolvedValue({
      ...base,
      goal: {
        ...base.goal,
        links: [
          {
            seriesId: '44444444-4444-4444-8444-444444444444',
            title: 'Run',
            promptMeasureId: MEASURE_ID,
            promptMeasureName: 'Distance',
          },
        ],
      },
    })
    await renderPage()
    const linked = within(screen.getByRole('region', { name: 'Linked habits' }))
    expect(linked.getByText('asks for: Distance')).toBeInTheDocument()
    expect(linked.getByRole('button', { name: 'Unlink Run' })).toBeInTheDocument()
    const habit = linked.getByRole('combobox', { name: 'Habit' })
    expect(
      within(habit)
        .getAllByRole('option')
        .map((o) => o.textContent),
    ).toEqual(['Choose a habit', 'Swim'])
    const measure = linked.getByRole('combobox', { name: 'Check-in measure (optional)' })
    expect(
      within(measure)
        .getAllByRole('option')
        .map((o) => o.textContent),
    ).toEqual(['None', 'Distance'])
  })

  it('offers "Friends see" on an active goal, reading its stored level', async () => {
    getGoalMock.mockResolvedValue({
      ...detail(),
      goal: { ...detail().goal, shareLevel: 'progress' },
    })
    await renderPage()
    const sharing = screen.getByRole('region', { name: 'Sharing' })
    expect(within(sharing).getByRole('combobox', { name: 'Friends see' })).toHaveTextContent(
      'Progress',
    )
  })

  it('has no sharing control on an archived goal, which friends never see', async () => {
    getGoalMock.mockResolvedValue(detail(new Date('2027-02-17T00:00:00Z')))
    await renderPage()
    expect(screen.queryByRole('region', { name: 'Sharing' })).not.toBeInTheDocument()
  })

  it('marks an archived goal and offers to restore it', async () => {
    getGoalMock.mockResolvedValue(detail(new Date('2027-02-17T00:00:00Z')))
    await renderPage()
    expect(screen.getByText('Archived')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Restore' })).toBeInTheDocument()
  })

  it.each(['dark', 'light'])('has no axe violations (%s theme)', async (theme) => {
    document.documentElement.className = theme
    const { container } = await renderPage()
    expect(await axe(container)).toHaveNoViolations()
  })
})
