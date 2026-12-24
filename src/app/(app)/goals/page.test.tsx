import { render, screen, within } from '@testing-library/react'
import { axe } from 'jest-axe'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { OwnerGoals } from '@/server/queries/goals'
import GoalsPage from './page'

const getGoalsMock = vi.hoisted(() => vi.fn())

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>()
  return {
    ...actual,
    ViewTransition: ({ children }: { readonly children: React.ReactNode }) => <>{children}</>,
  }
})
vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn() }),
  redirect: vi.fn(() => {
    throw new Error('REDIRECT')
  }),
}))
const getArchivedGoalsMock = vi.hoisted(() => vi.fn())
const getUnusedMeasuresMock = vi.hoisted(() => vi.fn())
vi.mock('@/server/queries/goals', () => ({
  getGoals: () => getGoalsMock(),
  getArchivedGoals: () => getArchivedGoalsMock(),
  getUnusedMeasures: () => getUnusedMeasuresMock(),
}))
vi.mock('@/server/actions/measures', () => ({ deleteMeasure: vi.fn() }))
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

const WITH_GOAL: OwnerGoals = {
  today: '2027-02-18',
  prefs: { massUnit: 'kg', distanceUnit: 'km' },
  goals: [
    {
      id: GOAL_ID,
      title: 'Run more',
      startedOn: '2027-02-14',
      targetDate: null,
      kind: 'ongoing',
      shareLevel: 'private',
      doneEvent: null,
      archivedAt: null,
      links: [],
      targets: [
        {
          id: 't1',
          goalId: GOAL_ID,
          measureId: 'm1',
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
  ],
  measures: [
    {
      id: 'm1',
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

const UNUSED = { id: 'm9', name: 'Old weight', dimension: 'mass', freeUnit: null }
const ARCHIVED_ID = '22222222-2222-4222-8222-222222222222'

beforeEach(() => {
  getGoalsMock.mockReset()
  getArchivedGoalsMock.mockReset()
  getArchivedGoalsMock.mockResolvedValue([])
  getUnusedMeasuresMock.mockReset()
  getUnusedMeasuresMock.mockResolvedValue([])
})

describe('GoalsPage', () => {
  it('sends a signed-out visitor to sign in', async () => {
    getGoalsMock.mockResolvedValue(null)
    await expect(GoalsPage()).rejects.toThrow('REDIRECT')
    const { redirect } = await import('next/navigation')
    expect(redirect).toHaveBeenLastCalledWith('/login?callbackUrl=%2Fgoals')
  })

  it('offers a New goal link and an empty state with no goals', async () => {
    getGoalsMock.mockResolvedValue({ ...WITH_GOAL, goals: [], measures: [] })
    render(await GoalsPage())
    expect(screen.getByRole('heading', { level: 1, name: 'Goals' })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'New goal' })).toHaveAttribute('href', '/goals/new')
    expect(screen.getByRole('heading', { level: 2, name: 'No goals yet' })).toBeInTheDocument()
  })

  it('lists each goal with its derived status', async () => {
    getGoalsMock.mockResolvedValue(WITH_GOAL)
    render(await GoalsPage())
    expect(screen.getByRole('link', { name: 'Run more' })).toHaveAttribute(
      'href',
      `/goals/${GOAL_ID}`,
    )
    expect(screen.getByText('Weekly running: 18 of 30 km this week')).toBeInTheDocument()
    expect(screen.getByText('On track')).toBeInTheDocument()
    expect(screen.getByText('60% there')).toBeInTheDocument()
    expect(screen.queryByText('No goals yet')).not.toBeInTheDocument()
  })

  it('shows no Archived section when nothing is archived', async () => {
    getGoalsMock.mockResolvedValue(WITH_GOAL)
    render(await GoalsPage())
    expect(screen.queryByRole('heading', { name: 'Archived' })).not.toBeInTheDocument()
  })

  it('links each archived goal to its page, where it can be restored', async () => {
    getGoalsMock.mockResolvedValue({ ...WITH_GOAL, goals: [], measures: [] })
    getArchivedGoalsMock.mockResolvedValue([{ id: ARCHIVED_ID, title: 'Old plan' }])
    render(await GoalsPage())
    // An archived goal is not an active one: the empty state still shows.
    expect(screen.getByRole('heading', { level: 2, name: 'No goals yet' })).toBeInTheDocument()
    const archived = screen.getByRole('region', { name: 'Archived' })
    expect(within(archived).getByRole('link', { name: 'Old plan' })).toHaveAttribute(
      'href',
      `/goals/${ARCHIVED_ID}`,
    )
  })

  it('shows no Unused measures section when every measure is used', async () => {
    getGoalsMock.mockResolvedValue(WITH_GOAL)
    render(await GoalsPage())
    expect(screen.queryByRole('heading', { name: 'Unused measures' })).not.toBeInTheDocument()
  })

  it('offers each unused measure for deletion, even with no goals', async () => {
    getGoalsMock.mockResolvedValue({ ...WITH_GOAL, goals: [], measures: [] })
    getUnusedMeasuresMock.mockResolvedValue([UNUSED])
    render(await GoalsPage())
    const unused = screen.getByRole('region', { name: 'Unused measures' })
    expect(within(unused).getByRole('button', { name: 'Delete Old weight' })).toBeInTheDocument()
  })

  it('sends a visitor signed out between the two reads to sign in', async () => {
    getGoalsMock.mockResolvedValue(WITH_GOAL)
    getArchivedGoalsMock.mockResolvedValue(null)
    await expect(GoalsPage()).rejects.toThrow('REDIRECT')
    const { redirect } = await import('next/navigation')
    expect(redirect).toHaveBeenLastCalledWith('/login?callbackUrl=%2Fgoals')
  })

  it.each(['dark', 'light'])('has no axe violations (%s theme)', async (theme) => {
    document.documentElement.className = theme
    getGoalsMock.mockResolvedValue(WITH_GOAL)
    getArchivedGoalsMock.mockResolvedValue([{ id: ARCHIVED_ID, title: 'Old plan' }])
    getUnusedMeasuresMock.mockResolvedValue([UNUSED])
    const { container } = render(<main>{await GoalsPage()}</main>)
    expect(await axe(container)).toHaveNoViolations()
  })
})

describe('GoalsPage: a long archived title', () => {
  it('may break anywhere', async () => {
    const word = 'w'.repeat(120)
    getGoalsMock.mockResolvedValue(WITH_GOAL)
    getArchivedGoalsMock.mockResolvedValue([{ id: GOAL_ID, title: word }])
    render(await GoalsPage())
    expect(screen.getByRole('link', { name: word })).toHaveClass('wrap-anywhere')
  })
})
