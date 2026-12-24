import { render, screen } from '@testing-library/react'
import { axe } from 'jest-axe'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import NewGoalPage from './page'

const authMock = vi.hoisted(() => vi.fn())
const getMeasureListMock = vi.hoisted(() => vi.fn())
const getUnitPrefsMock = vi.hoisted(() => vi.fn())

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>()
  return {
    ...actual,
    ViewTransition: ({ children }: { readonly children: React.ReactNode }) => <>{children}</>,
  }
})
vi.mock('@/auth', () => ({ auth: () => authMock() }))
vi.mock('next/navigation', () => ({
  redirect: vi.fn(() => {
    throw new Error('REDIRECT')
  }),
  useRouter: () => ({ push: vi.fn() }),
}))
vi.mock('@/server/queries/goals', () => ({
  getMeasureList: () => getMeasureListMock(),
  getUnitPrefs: () => getUnitPrefsMock(),
}))
vi.mock('@/server/actions/goals', () => ({ createGoal: vi.fn() }))
// The builder's follow-up writes after a template goal is saved.
vi.mock('@/server/actions/events', () => ({ createEvent: vi.fn() }))
vi.mock('@/server/actions/series', () => ({ createSeries: vi.fn() }))
vi.mock('@/server/actions/goal-links', () => ({ linkSeries: vi.fn() }))
vi.mock('@/server/viewer-zone', () => ({ getViewerTimeZone: async () => 'America/New_York' }))

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  // 03:00 UTC on Dec 8 is still Dec 7 in New York.
  vi.setSystemTime(new Date('2026-12-08T03:00:00Z'))
  authMock.mockResolvedValue({ user: { id: 'user-1' } })
  getMeasureListMock.mockResolvedValue([
    {
      id: '33333333-3333-4333-8333-333333333333',
      name: 'Morning runs',
      dimension: 'distance',
      freeUnit: null,
    },
  ])
  getUnitPrefsMock.mockResolvedValue({ massUnit: 'lb', distanceUnit: 'mi' })
})

afterEach(() => {
  vi.useRealTimers()
})

describe('NewGoalPage', () => {
  it('sends a signed-out visitor to sign in', async () => {
    authMock.mockResolvedValue(null)
    await expect(NewGoalPage()).rejects.toThrow('REDIRECT')
    const { redirect } = await import('next/navigation')
    expect(redirect).toHaveBeenLastCalledWith('/login?callbackUrl=%2Fgoals%2Fnew')
  })

  it('renders the builder with the owner’s measures and units, and a way back', async () => {
    render(await NewGoalPage())
    expect(screen.getByRole('heading', { level: 1, name: 'New goal' })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Goals' })).toHaveAttribute('href', '/goals')
    expect(screen.getByRole('option', { name: 'Morning runs' })).toBeInTheDocument()
    expect(screen.getByLabelText('Value (lb)')).toBeInTheDocument()
  })

  it('offers due dates from today in the viewer zone', async () => {
    render(await NewGoalPage())
    expect(screen.getByLabelText('Due (optional)')).toHaveAttribute('min', '2026-12-07')
  })

  it('keeps the page at the builder width', async () => {
    const { container } = render(await NewGoalPage())
    expect(container.querySelector('.max-w-3xl')).not.toBeNull()
  })

  it.each(['dark', 'light'])('has no axe violations (%s theme)', async (theme) => {
    document.documentElement.className = theme
    const { container } = render(<main>{await NewGoalPage()}</main>)
    expect(await axe(container)).toHaveNoViolations()
  })
})
