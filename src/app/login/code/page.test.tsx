import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { axe } from 'jest-axe'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { signInWithGoogle } from '@/auth'
import { signInWithEmailedCode } from '@/server/actions/sign-in-email'
import { emailIsOn } from '@/server/email/send'
import SignInCodePage, { metadata } from './page'

const { jar } = vi.hoisted(() => ({ jar: new Map<string, string>() }))
vi.mock('next/headers', () => ({
  cookies: async () => ({
    get: (name: string) => (jar.has(name) ? { name, value: jar.get(name) } : undefined),
  }),
}))
vi.mock('next/navigation', () => ({
  redirect: (url: string) => {
    throw new Error(`redirect ${url}`)
  },
}))
// `server-only` does not resolve in a browser-like test, so the ticket is plain
// JSON here; tests/unit/sign-in-code.test.ts holds what the real one refuses.
vi.mock('@/server/auth/sign-in-code-cookie', () => ({
  SIGN_IN_COOKIE: '__Host-cy_sign_in',
  SIGNED_IN_MARK: 'signed-in',
  openSignInTicket: (value: string | undefined, nowSeconds: number) => {
    if (!value?.startsWith('{')) return null
    const ticket = JSON.parse(value) as { readonly expiresAt: number }
    return ticket.expiresAt > nowSeconds ? ticket : null
  },
}))
vi.mock('@/auth', () => ({ signInWithGoogle: vi.fn(), signOut: vi.fn() }))
vi.mock('@/server/email/send', () => ({ emailIsOn: vi.fn() }))
vi.mock('@/server/actions/sign-in-email', () => ({
  sendSignInCodeAgain: vi.fn(),
  signInWithEmailedCode: vi.fn(),
}))

const COOKIE = '__Host-cy_sign_in'
const TEN_MINUTES = 600
const now = (): number => Math.floor(Date.now() / 1000)

function asked(returnTo = '/goals', expiresAt = now() + TEN_MINUTES): void {
  jar.set(COOKIE, JSON.stringify({ email: 'ada@example.com', returnTo, expiresAt }))
}

beforeEach(() => {
  vi.clearAllMocks()
  jar.clear()
  vi.mocked(emailIsOn).mockReturnValue(true)
})

describe('SignInCodePage', () => {
  it('takes the code of the browser that asked, and says where it went', async () => {
    asked()
    const { container } = render(await SignInCodePage())
    expect(screen.getByRole('heading', { level: 1, name: 'Check your email' })).toBeInTheDocument()
    expect(screen.getByText(/ada@example\.com/)).toBeInTheDocument()
    expect(screen.getByLabelText('Code from your email')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Use a different address' })).toHaveAttribute(
      'href',
      '/login?callbackUrl=%2Fgoals',
    )
    expect(await axe(container)).toHaveNoViolations()
  })

  it('leads to Google, keeping where they were going, when the account signs in that way', async () => {
    asked()
    vi.mocked(signInWithEmailedCode).mockResolvedValue({ error: 'Use Google.', google: true })
    render(await SignInCodePage())
    fireEvent.change(screen.getByLabelText('Code from your email'), { target: { value: '012345' } })
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }))
    const google = await screen.findByRole('button', { name: 'Continue with Google' })
    fireEvent.submit(google.closest('form')!)
    await waitFor(() => expect(signInWithGoogle).toHaveBeenCalledExactlyOnceWith('/goals'))
  })

  it('checks where it leads again', async () => {
    asked('//elsewhere.example')
    render(await SignInCodePage())
    expect(screen.getByRole('link', { name: 'Use a different address' })).toHaveAttribute(
      'href',
      '/login',
    )
  })

  // Next draws this page again in the answer to the accepted code.
  it('says so, and stays, for a browser that has just signed in', async () => {
    jar.set(COOKIE, 'signed-in')
    const { container } = render(await SignInCodePage())
    expect(screen.getByRole('heading', { name: 'You are signed in' })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Continue' })).toHaveAttribute('href', '/')
    expect(screen.queryByLabelText('Code from your email')).not.toBeInTheDocument()
    expect(await axe(container)).toHaveNoViolations()
  })

  it.each([
    ['no code was asked for', () => undefined],
    ['the cookie is not one of ours', () => jar.set(COOKIE, 'something-else')],
    ['the code has ended', () => asked('/goals', now())],
    [
      'email is off',
      () => {
        asked()
        vi.mocked(emailIsOn).mockReturnValue(false)
      },
    ],
  ])('goes back to the login page when %s', async (_why, arrange) => {
    arrange()
    await expect(SignInCodePage()).rejects.toThrow(new Error('redirect /login'))
  })

  it('stays out of search results', () => {
    expect(metadata.robots).toEqual({ index: false, follow: false })
  })
})
