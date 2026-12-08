import { render, screen } from '@testing-library/react'
import { axe } from 'jest-axe'
import { beforeEach, describe, expect, it, vi } from 'vitest'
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

beforeEach(() => {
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

describe('NewGoalPage', () => {
  it('sends a signed-out visitor to sign in', async () => {
    authMock.mockResolvedValue(null)
    await expect(NewGoalPage()).rejects.toThrow('REDIRECT')
  })

  it('renders the builder with the owner’s measures and units, and a way back', async () => {
    render(await NewGoalPage())
    expect(screen.getByRole('heading', { level: 1, name: 'New goal' })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Goals' })).toHaveAttribute('href', '/goals')
    expect(screen.getByRole('option', { name: 'Morning runs' })).toBeInTheDocument()
    expect(screen.getByLabelText('Value (lb)')).toBeInTheDocument()
  })

  it.each(['dark', 'light'])('has no axe violations (%s theme)', async (theme) => {
    document.documentElement.className = theme
    const { container } = render(<main>{await NewGoalPage()}</main>)
    expect(await axe(container)).toHaveNoViolations()
  })
})
