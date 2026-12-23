import { render, screen } from '@testing-library/react'
import { axe } from 'jest-axe'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { openSession } from '@/auth'
import { signsInByEmailOnly } from '@/server/auth/google-account'
import { authenticatorSince } from '@/server/mfa/authenticator'
import { listPasskeys } from '@/server/mfa/passkeys'
import { resetNeedsGoogle } from '@/server/mfa/reset'
import SetUpPage, { metadata } from './page'

vi.mock('@/auth', () => ({ openSession: vi.fn(), signInWithGoogle: vi.fn(), signOut: vi.fn() }))
vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn() }),
  redirect: (url: string) => {
    throw new Error(`redirect ${url}`)
  },
}))
vi.mock('@/lib/redis', () => ({ ratelimit: {} }))
vi.mock('@/db', () => ({ db: {} }))
vi.mock('@/server/mfa/authenticator', () => ({ authenticatorSince: vi.fn() }))
vi.mock('@/server/mfa/passkeys', () => ({ listPasskeys: vi.fn() }))
vi.mock('@/server/mfa/reset', () => ({ resetNeedsGoogle: vi.fn() }))
vi.mock('@/server/auth/google-account', () => ({ signsInByEmailOnly: vi.fn() }))
vi.mock('@/server/actions/sign-in-email', () => ({ askForSignInCode: vi.fn() }))
vi.mock('@/server/actions/security', () => ({}))
vi.mock('@/server/actions/mfa-reset', () => ({ emailSetUpCode: vi.fn(), proveSetUpEmail: vi.fn() }))

const LONG_AGO = new Date('2026-01-01T00:00:00Z')

interface Owes {
  readonly pending: boolean
  readonly mustSetUp: boolean
  readonly startedAt?: Date
  readonly emailPassedAt?: Date | null
}

function reads({ pending, mustSetUp, startedAt = new Date(), emailPassedAt = null }: Owes): void {
  const user = { id: 'u1', email: 'ada@example.com' }
  vi.mocked(openSession).mockResolvedValue({
    session: { id: 's1', startedAt, mfaPassedAt: null, emailPassedAt, user },
    pending,
    mustSetUp,
  } as Awaited<ReturnType<typeof openSession>>)
}

const page = (callbackUrl?: string): Promise<React.JSX.Element> =>
  SetUpPage({ searchParams: Promise.resolve({ callbackUrl }) })

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(listPasskeys).mockResolvedValue([])
  vi.mocked(authenticatorSince).mockResolvedValue(null)
  vi.mocked(resetNeedsGoogle).mockResolvedValue(false)
  vi.mocked(signsInByEmailOnly).mockResolvedValue(false)
  reads({ pending: true, mustSetUp: true, emailPassedAt: new Date() })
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

  it('asks for a code from the account email before anything can be added', async () => {
    reads({ pending: true, mustSetUp: true })
    const { container } = render(await page('/goals'))
    expect(screen.getByRole('button', { name: 'Email me a code' })).toBeEnabled()
    expect(screen.getByText(/we email a code to that address/)).toHaveTextContent('ada@example.com')
    expect(screen.queryByRole('button', { name: 'Add a passkey' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Set up an app' })).not.toBeInTheDocument()
    expect(listPasskeys).not.toHaveBeenCalled()
    expect(await axe(container)).toHaveNoViolations()
  })

  it('wants Google instead of that code when an emailed code opened the session', async () => {
    vi.mocked(resetNeedsGoogle).mockResolvedValue(true)
    reads({ pending: true, mustSetUp: true })
    const { container } = render(await page('/goals'))
    expect(screen.getByText('Sign in with Google to do this.')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Sign in with Google' })).toBeEnabled()
    expect(container.querySelector('input[name=callbackUrl]')).toHaveValue('/goals')
    expect(screen.queryByRole('button', { name: 'Email me a code' })).not.toBeInTheDocument()
    expect(screen.queryByText(/we email a code/)).not.toBeInTheDocument()
    expect(await axe(container)).toHaveNoViolations()
  })

  it('offers a passkey and an app once the email is proved', async () => {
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

  it('emails a code to someone with no Google sign-in to do it again with', async () => {
    vi.mocked(signsInByEmailOnly).mockResolvedValue(true)
    reads({ pending: true, mustSetUp: true, startedAt: LONG_AGO })
    const { container } = render(await page('/goals'))
    expect(screen.getByRole('textbox', { name: 'Email address' })).toHaveValue('ada@example.com')
    expect(screen.queryByRole('button', { name: /Google/ })).not.toBeInTheDocument()
    expect(await axe(container)).toHaveNoViolations()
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
