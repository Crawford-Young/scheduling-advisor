import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { axe } from 'jest-axe'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { openSession, signInWithGoogle, signOut } from '@/auth'
import { signsInByEmailOnly } from '@/server/auth/google-account'
import { authenticatorSince } from '@/server/mfa/authenticator'
import { listPasskeys } from '@/server/mfa/passkeys'
import { openResetOf, resetNeedsGoogle } from '@/server/mfa/reset'
import { canReset } from '@/server/mfa/reset-notices'
import VerifyPage, { metadata } from './page'

vi.mock('@/auth', () => ({ openSession: vi.fn(), signInWithGoogle: vi.fn(), signOut: vi.fn() }))
vi.mock('next/navigation', () => ({
  redirect: (url: string) => {
    throw new Error(`redirect ${url}`)
  },
}))
vi.mock('@/components/login/verify-step', () => ({
  VerifyStep: (props: object) => <output>{JSON.stringify(props)}</output>,
}))
vi.mock('@/lib/redis', () => ({ ratelimit: {} }))
vi.mock('@/db', () => ({ db: {} }))
vi.mock('@/server/mfa/reset', () => ({
  isReady: ({ readyAt }: { readonly readyAt: Date }) => readyAt <= new Date(),
  openResetOf: vi.fn(),
  resetNeedsGoogle: vi.fn(),
}))
vi.mock('@/server/auth/google-account', () => ({ signsInByEmailOnly: vi.fn() }))
vi.mock('@/server/actions/sign-in-email', () => ({ askForSignInCode: vi.fn() }))
vi.mock('@/server/mfa/reset-notices', () => ({ canReset: vi.fn() }))
vi.mock('@/server/mfa/authenticator', () => ({ authenticatorSince: vi.fn() }))
vi.mock('@/server/mfa/passkeys', () => ({ listPasskeys: vi.fn() }))

const NOW = new Date()
const LONG_AGO = new Date('2026-01-01T00:00:00Z')

function reads(over: { startedAt?: Date; mfaPassedAt?: Date | null; pending?: boolean }): void {
  const { startedAt = LONG_AGO, mfaPassedAt = null, pending = false } = over
  const user = { id: 'u1', email: 'someone@example.com' }
  vi.mocked(openSession).mockResolvedValue({
    session: { id: 's1', startedAt, mfaPassedAt, user },
    pending,
  } as Awaited<ReturnType<typeof openSession>>)
}

const page = (callbackUrl?: string): Promise<React.JSX.Element> =>
  VerifyPage({ searchParams: Promise.resolve({ callbackUrl }) })

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(listPasskeys).mockResolvedValue([])
  vi.mocked(authenticatorSince).mockResolvedValue(null)
  vi.mocked(openResetOf).mockResolvedValue(null)
  vi.mocked(resetNeedsGoogle).mockResolvedValue(false)
  vi.mocked(signsInByEmailOnly).mockResolvedValue(false)
  reads({})
})

describe('VerifyPage', () => {
  it('sends a signed-out person to sign in, keeping where they were going', async () => {
    vi.mocked(openSession).mockResolvedValue({ session: null, pending: false, mustSetUp: false })
    await expect(page('/goals')).rejects.toThrow('redirect /login?callbackUrl=%2Fgoals')
  })

  it('has a session whose second step was reset set up a new one', async () => {
    vi.mocked(openSession).mockResolvedValue({
      session: { id: 's1', user: {} },
      pending: true,
      mustSetUp: true,
    } as Awaited<ReturnType<typeof openSession>>)
    await expect(page('/goals')).rejects.toThrow('redirect /login/setup?callbackUrl=%2Fgoals')
  })

  it('offers a reset only to a session that still owes the step, and only when one can run', async () => {
    const lost = { name: 'Lost your device and your codes?' }
    vi.mocked(listPasskeys).mockResolvedValue([{ id: 'p' } as never])
    vi.mocked(canReset).mockReturnValue(true)
    reads({ pending: true })
    const first = render(await page('/goals'))
    expect(screen.getByRole('link', lost)).toHaveAttribute('href', '/login/reset')
    first.unmount()
    reads({ mfaPassedAt: LONG_AGO })
    const second = render(await page('/goals'))
    expect(screen.queryByRole('link', lost)).not.toBeInTheDocument()
    second.unmount()
    vi.mocked(canReset).mockReturnValue(false)
    reads({ pending: true })
    render(await page('/goals'))
    expect(screen.queryByRole('link', lost)).not.toBeInTheDocument()
  })

  it.each([
    ['2199-01-01', 'Your reset has started'],
    ['2020-01-01', 'Finish your reset'],
  ])('says where a reset stands: ready %s', async (readyAt, name) => {
    vi.mocked(canReset).mockReturnValue(true)
    vi.mocked(openResetOf).mockResolvedValue({ readyAt: new Date(readyAt) } as never)
    reads({ pending: true })
    render(await page())
    expect(screen.getByRole('link', { name })).toHaveAttribute('href', '/login/reset')
  })

  it('has a session an emailed code opened sign in with Google before a reset', async () => {
    vi.mocked(listPasskeys).mockResolvedValue([{ id: 'p' } as never])
    vi.mocked(canReset).mockReturnValue(true)
    vi.mocked(resetNeedsGoogle).mockResolvedValue(true)
    reads({ pending: true })
    const { container } = render(await page('/goals'))
    expect(screen.queryByRole('link')).not.toBeInTheDocument()
    expect(screen.getByText(/Sign in with Google to do this\./)).toBeInTheDocument()
    expect(await axe(container)).toHaveNoViolations()
    const google = screen.getByRole('button', { name: 'Sign in with Google' })
    fireEvent.submit(google.closest('form')!)
    await waitFor(() => expect(signInWithGoogle).toHaveBeenCalledExactlyOnceWith('/goals'))
  })

  it('passes on whoever proved themselves a moment ago', async () => {
    reads({ startedAt: NOW })
    await expect(page('/goals')).rejects.toThrow('redirect /goals')
    reads({ mfaPassedAt: NOW })
    await expect(page('https://elsewhere.example')).rejects.toThrow('redirect /')
  })

  it('asks for the second step of a session that has not passed it, however new', async () => {
    reads({ startedAt: NOW, pending: true })
    vi.mocked(authenticatorSince).mockResolvedValue(LONG_AGO)
    const { container } = render(await page('/goals'))
    expect(screen.getByRole('status')).toHaveTextContent(
      JSON.stringify({ target: '/goals', hasPasskey: false, hasAuthenticator: true }),
    )
    expect(screen.getByText('Signed in as someone@example.com.')).toBeInTheDocument()
    expect(screen.queryByRole('link', { name: 'Not now' })).not.toBeInTheDocument()
    expect(await axe(container)).toHaveNoViolations()
  })

  it('asks for it again when it was passed a while ago', async () => {
    reads({ mfaPassedAt: LONG_AGO })
    vi.mocked(listPasskeys).mockResolvedValue([{ id: 'p' } as never])
    render(await page('/settings?tab=a&confirmed=1'))
    expect(screen.getByRole('status')).toHaveTextContent('"hasPasskey":true')
    expect(
      screen.getByText(/What you are about to do affects how your account is protected/),
    ).toBeInTheDocument()
    // Leaving confirms nothing, so the way back is not marked as if it had.
    expect(screen.getByRole('link', { name: 'Not now' })).toHaveAttribute('href', '/settings?tab=a')
  })

  it('has someone with no second step sign in again', async () => {
    render(await page('/settings/security'))
    const button = screen.getByRole('button', { name: 'Sign in again with Google' })
    fireEvent.submit(button.closest('form')!)
    await waitFor(() => expect(signInWithGoogle).toHaveBeenCalledWith('/settings/security'))
  })

  it('emails a code to someone with no second step and no Google sign-in', async () => {
    vi.mocked(signsInByEmailOnly).mockResolvedValue(true)
    const { container } = render(await page('/settings/security'))
    expect(screen.getByRole('textbox', { name: 'Email address' })).toHaveValue(
      'someone@example.com',
    )
    expect(screen.getByRole('button', { name: 'Email me a code' })).toBeEnabled()
    expect(screen.queryByRole('button', { name: /Google/ })).not.toBeInTheDocument()
    expect(signsInByEmailOnly).toHaveBeenCalledExactlyOnceWith('u1')
    expect(await axe(container)).toHaveNoViolations()
  })

  it('takes only a page of ours from the form', async () => {
    const { container } = render(await page('/settings/security'))
    const field = container.querySelector<HTMLInputElement>('input[name=callbackUrl]')!
    field.value = '//elsewhere.example'
    fireEvent.submit(field.closest('form')!)
    await waitFor(() => expect(signInWithGoogle).toHaveBeenLastCalledWith('/'))
    field.remove()
    fireEvent.submit(screen.getByRole('button', { name: /again/ }).closest('form')!)
    await waitFor(() => expect(signInWithGoogle).toHaveBeenCalledTimes(2))
    expect(signInWithGoogle).toHaveBeenLastCalledWith('/')
  })

  it('lets them leave for another account', async () => {
    render(await page())
    fireEvent.submit(
      screen.getByRole('button', { name: 'Use a different account' }).closest('form')!,
    )
    await waitFor(() => expect(signOut).toHaveBeenCalledOnce())
  })

  it('stays out of search results', () => {
    expect(metadata.robots).toEqual({ index: false, follow: false })
  })
})
