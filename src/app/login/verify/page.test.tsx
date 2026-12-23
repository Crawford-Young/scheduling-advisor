import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { axe } from 'jest-axe'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { openSession, signInWithGoogle, signOut } from '@/auth'
import { authenticatorSince } from '@/server/mfa/authenticator'
import { signOutDevice } from '@/server/mfa/devices'
import { listPasskeys } from '@/server/mfa/passkeys'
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
vi.mock('@/db', () => ({ db: {} }))
vi.mock('@/lib/rate-limit-guard', () => ({ checkRateLimit: vi.fn() }))
vi.mock('@/server/mfa/authenticator', () => ({ authenticatorSince: vi.fn() }))
vi.mock('@/server/mfa/devices', () => ({ signOutDevice: vi.fn() }))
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
  reads({})
})

describe('VerifyPage', () => {
  it('sends a signed-out person to sign in, keeping where they were going', async () => {
    vi.mocked(openSession).mockResolvedValue({ session: null, pending: false })
    await expect(page('/goals')).rejects.toThrow('redirect /login?callbackUrl=%2Fgoals')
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
    expect(await axe(container)).toHaveNoViolations()
  })

  it('asks for it again when it was passed a while ago', async () => {
    reads({ mfaPassedAt: LONG_AGO })
    vi.mocked(listPasskeys).mockResolvedValue([{ id: 'p' } as never])
    render(await page())
    expect(screen.getByRole('status')).toHaveTextContent('"hasPasskey":true')
  })

  it('has someone with no second step sign in again, ending the old session first', async () => {
    render(await page('/settings/security'))
    const button = screen.getByRole('button', { name: 'Sign in again with Google' })
    fireEvent.submit(button.closest('form')!)
    await waitFor(() => expect(signInWithGoogle).toHaveBeenCalledWith('/settings/security'))
    expect(signOutDevice).toHaveBeenCalledExactlyOnceWith('u1', 's1')
  })

  it('takes only a page of ours from the form, and copes with the session having ended', async () => {
    const { container } = render(await page('/settings/security'))
    vi.mocked(openSession).mockResolvedValue({ session: null, pending: false })
    const field = container.querySelector<HTMLInputElement>('input[name=callbackUrl]')!
    field.value = '//elsewhere.example'
    fireEvent.submit(field.closest('form')!)
    await waitFor(() => expect(signInWithGoogle).toHaveBeenLastCalledWith('/'))
    field.remove()
    fireEvent.submit(screen.getByRole('button', { name: /again/ }).closest('form')!)
    await waitFor(() => expect(signInWithGoogle).toHaveBeenCalledTimes(2))
    expect(signInWithGoogle).toHaveBeenLastCalledWith('/')
    expect(signOutDevice).not.toHaveBeenCalled()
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
