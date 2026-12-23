import { render, screen } from '@testing-library/react'
import { axe } from 'jest-axe'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { openSession } from '@/auth'
import { authenticatorSince } from '@/server/mfa/authenticator'
import { listPasskeys } from '@/server/mfa/passkeys'
import SetUpPage, { metadata } from './page'

vi.mock('@/auth', () => ({ openSession: vi.fn(), signInWithGoogle: vi.fn(), signOut: vi.fn() }))
vi.mock('next/navigation', () => ({
  redirect: (url: string) => {
    throw new Error(`redirect ${url}`)
  },
}))
vi.mock('@/lib/redis', () => ({ ratelimit: {} }))
vi.mock('@/db', () => ({ db: {} }))
vi.mock('@/server/mfa/authenticator', () => ({ authenticatorSince: vi.fn() }))
vi.mock('@/server/mfa/passkeys', () => ({ listPasskeys: vi.fn() }))
vi.mock('@/server/actions/security', () => ({}))

const LONG_AGO = new Date('2026-01-01T00:00:00Z')

interface Owes {
  readonly pending: boolean
  readonly mustSetUp: boolean
  readonly startedAt?: Date
}

function reads({ pending, mustSetUp, startedAt = new Date() }: Owes): void {
  const user = { id: 'u1', email: 'ada@example.com' }
  vi.mocked(openSession).mockResolvedValue({
    session: { id: 's1', startedAt, mfaPassedAt: null, user },
    pending,
    mustSetUp,
  } as Awaited<ReturnType<typeof openSession>>)
}

const page = (callbackUrl?: string): Promise<React.JSX.Element> =>
  SetUpPage({ searchParams: Promise.resolve({ callbackUrl }) })

beforeEach(() => {
  vi.mocked(listPasskeys).mockResolvedValue([])
  vi.mocked(authenticatorSince).mockResolvedValue(null)
  reads({ pending: true, mustSetUp: true })
})

describe('SetUpPage', () => {
  it('sends a signed-out person to sign in', async () => {
    vi.mocked(openSession).mockResolvedValue({ session: null, pending: false, mustSetUp: false })
    await expect(page('/goals')).rejects.toThrow('redirect /login?callbackUrl=%2Fgoals')
  })

  it('never lets a session past that owes the step it already has', async () => {
    reads({ pending: true, mustSetUp: false })
    await expect(page('/goals')).rejects.toThrow('redirect /login/verify?callbackUrl=%2Fgoals')
  })

  it('has nothing to offer someone who never had to', async () => {
    reads({ pending: false, mustSetUp: false })
    await expect(page('/goals')).rejects.toThrow('redirect /goals')
  })

  it('offers a passkey and an app right after signing in', async () => {
    const { container } = render(await page('/goals'))
    expect(screen.getByRole('button', { name: 'Add a passkey' })).toBeEnabled()
    expect(screen.getByRole('button', { name: 'Set up an app' })).toBeEnabled()
    expect(screen.getByRole('button', { name: 'Use a different account' })).toBeInTheDocument()
    expect(screen.queryByRole('link', { name: 'Continue' })).not.toBeInTheDocument()
    expect(await axe(container)).toHaveNoViolations()
  })

  it('asks someone who signed in a while ago to do it again first', async () => {
    reads({ pending: true, mustSetUp: true, startedAt: LONG_AGO })
    const { container } = render(await page('/goals'))
    expect(screen.getByRole('button', { name: 'Sign in again with Google' })).toBeInTheDocument()
    expect(container.querySelector('input[name=callbackUrl]')).toHaveValue('/goals')
    expect(screen.queryByRole('button', { name: 'Add a passkey' })).not.toBeInTheDocument()
  })

  it('stays put once one is added, with the way on and nothing to remove', async () => {
    reads({ pending: false, mustSetUp: false })
    vi.mocked(listPasskeys).mockResolvedValue([
      { id: 'p1', name: 'Phone', createdAt: LONG_AGO, lastUsedAt: null },
    ])
    vi.mocked(authenticatorSince).mockResolvedValue(LONG_AGO)
    const { container } = render(await page('/goals'))
    expect(screen.getByText('Phone')).toBeInTheDocument()
    expect(screen.getByText('Your app is set up.')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Continue' })).toHaveAttribute('href', '/goals')
    expect(screen.queryByRole('button', { name: /Remove/ })).not.toBeInTheDocument()
    expect(await axe(container)).toHaveNoViolations()
  })

  it('stays out of search results', () => {
    expect(metadata.robots).toEqual({ index: false, follow: false })
  })
})
