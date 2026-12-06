import { render, screen, within } from '@testing-library/react'
import { axe } from 'jest-axe'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import MePage from './page'

const authMock = vi.fn()
const getTokenBalanceMock = vi.fn()
const findUserMock = vi.fn()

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

vi.mock('@/auth', () => ({ auth: () => authMock(), signOut: vi.fn() }))
vi.mock('next/navigation', () => ({
  redirect: vi.fn(() => {
    throw new Error('REDIRECT')
  }),
}))
vi.mock('@/server/queries/tokens', () => ({
  getTokenBalance: (...args: unknown[]) => getTokenBalanceMock(...args),
}))
vi.mock('@/db', () => ({
  db: { query: { users: { findFirst: (...args: unknown[]) => findUserMock(...args) } } },
}))
vi.mock('@/components/layout/nav-progress', () => ({ LinkPendingReporter: () => null }))
vi.mock('@/lib/ui', () => ({
  PageHeader: ({ title }: { readonly title: React.ReactNode }) => <h1>{title}</h1>,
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

async function renderMe(): Promise<void> {
  render(<main>{await MePage()}</main>)
}

describe('MePage', () => {
  beforeEach(() => {
    authMock.mockReset().mockResolvedValue({ user: { id: 'user-1', name: 'Ada Lovelace' } })
    getTokenBalanceMock.mockReset().mockResolvedValue(42)
    findUserMock.mockReset().mockResolvedValue({ username: 'ada' })
  })

  it('redirects to /login when signed out', async () => {
    authMock.mockResolvedValue(null)
    await expect(MePage()).rejects.toThrow('REDIRECT')
  })

  it('reads the balance for the session user only', async () => {
    await renderMe()
    expect(getTokenBalanceMock).toHaveBeenCalledWith('user-1')
    expect(findUserMock).toHaveBeenCalledTimes(1)
  })

  it('has a visible "Me" heading', async () => {
    await renderMe()
    expect(screen.getByRole('heading', { level: 1, name: 'Me' })).toBeInTheDocument()
  })

  it('links Profile to the member’s public page, showing the handle', async () => {
    await renderMe()
    const profile = screen.getByRole('link', { name: /Profile/ })
    expect(profile).toHaveAttribute('href', '/u/ada')
    expect(profile).toHaveTextContent('@ada')
  })

  it('sends a member with no username to the Settings profile section to pick one', async () => {
    findUserMock.mockResolvedValue({ username: null })
    await renderMe()
    const profile = screen.getByRole('link', { name: /Profile/ })
    expect(profile).toHaveAttribute('href', '/settings#profile')
    expect(profile).toHaveTextContent('Choose a username')
  })

  it('treats a missing user row like a missing username', async () => {
    findUserMock.mockResolvedValue(undefined)
    await renderMe()
    expect(screen.getByRole('link', { name: /Profile/ })).toHaveAttribute(
      'href',
      '/settings#profile',
    )
  })

  it('links Tokens with the current balance, and Settings', async () => {
    await renderMe()
    const tokens = screen.getByRole('link', { name: /Tokens/ })
    expect(tokens).toHaveAttribute('href', '/tokens')
    expect(tokens).toHaveTextContent('42')
    expect(screen.getByRole('link', { name: /Settings/ })).toHaveAttribute('href', '/settings')
  })

  it('lists the destinations in one list, in order: Profile, Tokens, Settings', async () => {
    await renderMe()
    const nav = screen.getByRole('navigation', { name: 'Account' })
    const labels = within(nav)
      .getAllByRole('link')
      .map((link) => link.textContent)
    expect(labels).toEqual(['Profile@ada', 'Tokens42', 'Settings'])
  })

  it('offers Sign out as a submit button in a form', async () => {
    await renderMe()
    const signOut = screen.getByRole('button', { name: 'Sign out' })
    expect(signOut).toHaveAttribute('type', 'submit')
    expect(signOut.closest('form')).not.toBeNull()
    expect(signOut.className.split(/\s+/)).toContain('min-h-12')
  })

  it('is a form-width page (max-w-2xl) in a reveal ViewTransition', async () => {
    await renderMe()
    expect(screen.getByTestId('view-transition')).toHaveAttribute('data-enter', 'reveal-enter')
    expect(screen.getByTestId('view-transition')).toHaveAttribute('data-default', 'none')
    expect(screen.getByTestId('stagger-reveal')).toHaveClass('mx-auto', 'max-w-2xl', 'space-y-6')
  })

  it('passes axe', async () => {
    render(<main>{await MePage()}</main>)
    expect(await axe(document.body)).toHaveNoViolations()
  })
})
