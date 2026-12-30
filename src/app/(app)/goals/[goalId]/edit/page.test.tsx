import { fireEvent, render, screen, within } from '@testing-library/react'
import { axe } from 'jest-axe'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { OwnerGoalDetail, OwnerMeasureSummary, OwnerTarget } from '@/server/queries/goals'
import EditGoalPage from './page'

const getGoalMock = vi.hoisted(() => vi.fn())
const getMeasureListMock = vi.hoisted(() => vi.fn())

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
  useRouter: () => ({ push: vi.fn() }),
}))
vi.mock('@/server/queries/goals', () => ({
  getGoal: (id: string) => getGoalMock(id),
  getMeasureList: () => getMeasureListMock(),
}))
vi.mock('@/server/actions/goals', () => ({ createGoal: vi.fn(), saveGoalChanges: vi.fn() }))
vi.mock('@/server/actions/events', () => ({ createEvent: vi.fn() }))
vi.mock('@/server/actions/series', () => ({ createSeries: vi.fn() }))
vi.mock('@/server/actions/goal-links', () => ({ linkSeries: vi.fn() }))

const GOAL_ID = '11111111-1111-4111-8111-111111111111'
const RUNS_ID = '33333333-3333-4333-8333-333333333333'
const WEIGHT_ID = '22222222-2222-4222-8222-222222222222'
const SLEEP_ID = '99999999-9999-4999-8999-999999999999'

const MEASURES: readonly OwnerMeasureSummary[] = [
  { id: WEIGHT_ID, name: 'Body weight', dimension: 'mass', freeUnit: null },
  { id: RUNS_ID, name: 'Distance', dimension: 'distance', freeUnit: null },
  // A measure no target of this goal reads: only the owner's whole list holds it.
  { id: SLEEP_ID, name: 'Sleep', dimension: 'duration', freeUnit: null },
]

function target(fields: Partial<OwnerTarget>): OwnerTarget {
  return {
    id: 'aaaaaaaa-aaaa-4aaa-8aaa-000000000001',
    goalId: GOAL_ID,
    measureId: RUNS_ID,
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
    ...fields,
  }
}

function detail(archivedAt: Date | null = null): OwnerGoalDetail {
  return {
    today: '2027-02-18',
    prefs: { massUnit: 'lb', distanceUnit: 'mi' },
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
      targets: [target({})],
    },
    measures: [],
  }
}

function milestoneDetail(): OwnerGoalDetail {
  const base = detail()
  return {
    ...base,
    goal: {
      ...base.goal,
      kind: 'milestone',
      targetDate: '2027-10-10',
      targets: [
        target({}),
        target({
          id: 'aaaaaaaa-aaaa-4aaa-8aaa-000000000002',
          position: 1,
          label: 'Checkpoint run',
          kind: 'checkpoint',
          window: 'entry',
          aggregation: 'max',
          comparator: 'gte',
          value: 10,
          dueOn: '2027-08-01',
        }),
        target({
          id: 'aaaaaaaa-aaaa-4aaa-8aaa-000000000003',
          position: 2,
          measureId: WEIGHT_ID,
          label: 'Race weight',
          kind: 'change',
          window: 'entry',
          aggregation: 'latest',
          value: -5,
          baseline: 82,
          startsOn: '2027-02-14',
        }),
      ],
    },
  }
}

async function renderPage(): Promise<ReturnType<typeof render>> {
  return render(<main>{await EditGoalPage({ params: Promise.resolve({ goalId: GOAL_ID }) })}</main>)
}

function targetGroup(n: number): ReturnType<typeof within> {
  return within(screen.getByRole('group', { name: `Target ${n}` }))
}

beforeEach(() => {
  getGoalMock.mockReset()
  getGoalMock.mockResolvedValue(detail())
  getMeasureListMock.mockReset()
  getMeasureListMock.mockResolvedValue(MEASURES)
})

describe('EditGoalPage', () => {
  it('is not found for a goal the caller cannot read', async () => {
    getGoalMock.mockResolvedValue(null)
    await expect(EditGoalPage({ params: Promise.resolve({ goalId: 'nope' }) })).rejects.toThrow(
      'NOT_FOUND',
    )
    expect(getGoalMock).toHaveBeenCalledWith('nope')
  })

  it('is not found for an archived goal', async () => {
    getGoalMock.mockResolvedValue(detail(new Date('2027-02-17T12:00:00Z')))
    await expect(EditGoalPage({ params: Promise.resolve({ goalId: GOAL_ID }) })).rejects.toThrow(
      'NOT_FOUND',
    )
  })

  it('heads the page "Edit goal" with a way back to the goal', async () => {
    await renderPage()
    expect(getGoalMock).toHaveBeenCalledWith(GOAL_ID)
    expect(screen.getByRole('heading', { level: 1, name: 'Edit goal' })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Back to goal' })).toHaveAttribute(
      'href',
      `/goals/${GOAL_ID}`,
    )
  })

  it('keeps the page at the builder width', async () => {
    const { container } = await renderPage()
    expect(container.querySelector('.max-w-3xl')).not.toBeNull()
  })

  it('opens the builder in edit mode, filled in from the stored goal in the owner’s units', async () => {
    await renderPage()
    expect(screen.getByLabelText('Title')).toHaveValue('Run more')
    expect(screen.getByLabelText('Goal kind')).toHaveValue('ongoing')
    expect(targetGroup(1).getByLabelText('Measure')).toHaveValue(RUNS_ID)
    expect(targetGroup(1).getByLabelText('Value (mi)')).toHaveValue('18.64')
    expect(screen.getByRole('button', { name: 'Save changes' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Create goal' })).not.toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Cancel' })).toHaveAttribute(
      'href',
      `/goals/${GOAL_ID}`,
    )
  })

  it('offers every measure the owner has, not only the ones this goal reads', async () => {
    await renderPage()
    expect(targetGroup(1).getByRole('option', { name: 'Sleep' })).toBeInTheDocument()
  })

  it('carries a milestone’s target date, checkpoint and stored starting value', async () => {
    getGoalMock.mockResolvedValue(milestoneDetail())
    await renderPage()
    expect(screen.getByLabelText('Goal kind')).toHaveValue('milestone')
    expect(screen.getByLabelText('Target date')).toHaveValue('2027-10-10')
    expect(targetGroup(2).getByLabelText('Goal type')).toHaveValue('checkpoint')
    expect(targetGroup(2).getByLabelText('Due')).toHaveValue('2027-08-01')
    const baseline = targetGroup(3).getByLabelText('Starting value (lb)')
    expect(baseline).toHaveValue('180.8')
    expect(baseline).toHaveAttribute('readonly')
  })

  it('tells a moved milestone what happens to its linked done event (#279)', async () => {
    const base = milestoneDetail()
    getGoalMock.mockResolvedValue({
      ...base,
      goal: {
        ...base.goal,
        doneEvent: { id: 'ev-1', title: 'City marathon', startAt: null, completed: false },
      },
    })
    await renderPage()
    fireEvent.change(screen.getByLabelText('Target date'), { target: { value: '2027-10-24' } })
    expect(screen.getByText(/“City marathon” stays this goal’s done event/)).toBeInTheDocument()
  })

  it.each(['dark', 'light'])('has no axe violations (%s theme)', async (theme) => {
    document.documentElement.className = theme
    getGoalMock.mockResolvedValue(milestoneDetail())
    const { container } = await renderPage()
    expect(await axe(container)).toHaveNoViolations()
  })
})
