import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { axe } from 'jest-axe'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { openSession, signInWithGoogle } from '@/auth'
import { askForSignInCode } from '@/server/actions/sign-in-email'
import { emailIsOn } from '@/server/email/send'

import LoginPage, { metadata } from './page'

vi.mock('@/auth', () => ({ openSession: vi.fn(), signInWithGoogle: vi.fn() }))
vi.mock('@/components/login/passkey-sign-in', () => ({
  PasskeySignIn: ({ target }: { target: string }) => (
    <output data-testid="passkey">{target}</output>
  ),
}))
vi.mock('@/server/actions/sign-in-email', () => ({ askForSignInCode: vi.fn() }))
vi.mock('@/server/email/send', () => ({ emailIsOn: vi.fn() }))
vi.mock('next/navigation', () => ({
  redirect: (url: string) => {
    throw new Error(`redirect ${url}`)
  },
}))

const ORIGIN = 'https://cybond.crawfordyoung.dev'

async function loginPage(
  searchParams: Record<string, string | string[] | undefined> = {},
): Promise<React.JSX.Element> {
  return LoginPage({ searchParams: Promise.resolve(searchParams) })
}

describe('LoginPage', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(emailIsOn).mockReturnValue(true)
    vi.mocked(askForSignInCode).mockResolvedValue({ error: 'No.' })
    vi.mocked(openSession).mockResolvedValue({ session: null, pending: false, mustSetUp: false })
  })

  it('shows the app name, the tagline and the Google sign-in button', async () => {
    render(await loginPage())
    expect(screen.getByRole('heading', { level: 1, name: 'Cybond' })).toBeInTheDocument()
    expect(screen.getByText('A calendar that plans around you.')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Continue with Google' })).toBeInTheDocument()
  })

  it('offers a passkey too, leading where the person was going', async () => {
    render(await loginPage({ callbackUrl: '/goals' }))
    expect(screen.getByTestId('passkey')).toHaveTextContent('/goals')
  })

  it('offers a code by email after the passkey, and only while email is on', async () => {
    const { unmount } = render(await loginPage({ callbackUrl: '/goals' }))
    const field = screen.getByRole('textbox', { name: 'Email address' })
    expect(field).toHaveValue('')
    const passkey = screen.getByTestId('passkey')
    expect(passkey.compareDocumentPosition(field) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    fireEvent.change(field, { target: { value: 'ada@example.com' } })
    fireEvent.submit(field.closest('form')!)
    await waitFor(() =>
      expect(askForSignInCode).toHaveBeenCalledExactlyOnceWith('ada@example.com', '/goals'),
    )
    unmount()
    vi.mocked(emailIsOn).mockReturnValue(false)
    render(await loginPage())
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument()
  })

  // dvh, not vh: on phones 100vh is the viewport with the browser toolbar
  // hidden, so a min-h-screen page always scrolls a little.
  it('fills the dynamic viewport height, not the toolbar-hidden 100vh', async () => {
    render(await loginPage())
    const tokens = screen.getByRole('main').className.split(/\s+/)
    expect(tokens).toContain('min-h-dvh')
    expect(tokens).not.toContain('min-h-screen')
  })

  // cybond-specs#16: the page says what the app is before asking for anything.
  it('shows the brand crest beside the wordmark', async () => {
    const { container } = render(await loginPage())
    expect(container.querySelectorAll('svg [data-crest-lobe]')).toHaveLength(4)
  })

  it('says in one sentence what the app does', async () => {
    render(await loginPage())
    expect(
      screen.getByText('Tell Cy your habits and goals, and Cy finds time for them in your week.'),
    ).toBeInTheDocument()
  })

  it('lists three things the app does', async () => {
    render(await loginPage())
    const list = screen.getByRole('list', { name: 'What Cybond does' })
    const items = within(list).getAllByRole('listitem')
    expect(items.map((item) => item.textContent)).toEqual([
      'Plans your week around your fixed events',
      'Habits with weekly targets; friends see only what you share',
      'Reminders on your phone',
    ])
  })

  it('explains the product before the Google button', async () => {
    render(await loginPage())
    const list = screen.getByRole('list', { name: 'What Cybond does' })
    const button = screen.getByRole('button', { name: 'Continue with Google' })
    expect(list.compareDocumentPosition(button) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  // Sign-in is identity-only (openid email profile); calendar access is the
  // separate connect flow (docs/agents/auth-and-google.md).
  it('says calendar access is asked only when the calendar is connected', async () => {
    render(await loginPage())
    expect(
      screen.getByText(
        'Signing in shares your name, email address and profile photo. Google asks about your calendar only if you connect it later.',
      ),
    ).toBeInTheDocument()
  })

  it('links to both policy pages', async () => {
    render(await loginPage())
    expect(screen.getByRole('link', { name: 'Privacy' })).toHaveAttribute('href', '/privacy')
    expect(screen.getByRole('link', { name: 'Terms' })).toHaveAttribute('href', '/terms')
  })

  // The served HTML is what a visitor without JavaScript (or a crawler that
  // reads the raw page) gets: no block may start hidden and wait for a script.
  it('renders no element in a hidden initial state', async () => {
    const { container } = render(await loginPage())
    expect(container.querySelectorAll('[style*="opacity"]')).toHaveLength(0)
  })

  it('signs in with Google and returns to the home page', async () => {
    const { container } = render(await loginPage())
    fireEvent.submit(container.querySelector('form')!)
    await waitFor(() => expect(signInWithGoogle).toHaveBeenCalledWith('/'))
  })

  // cybond-specs#37, #461: the proxy, a signed-out API call and the OAuth
  // authorize endpoint send a person here with callbackUrl; only a same-origin
  // relative path to a page is honoured (`loginCallbackTarget`).
  it.each([
    '/calendar',
    '/calendar?view=week&date=2026-12-10',
    '/chat/abc123',
    '/oauth/consent?client_id=dcr_abc&state=xyz',
  ])('returns to the page %s it was sent from', async (back) => {
    const { container } = render(await loginPage({ callbackUrl: back }))
    expect(container.querySelector('input[name="callbackUrl"]')).toHaveValue(back)
    fireEvent.submit(container.querySelector('form')!)
    await waitFor(() => expect(signInWithGoogle).toHaveBeenCalledWith(back))
  })

  it('returns to the OAuth authorize URL it was sent from', async () => {
    const back = '/oauth/authorize?client_id=dcr_abc&redirect_uri=https%3A%2F%2Fclaude.ai%2Fcb'
    const { container } = render(await loginPage({ callbackUrl: back }))
    fireEvent.submit(container.querySelector('form')!)
    await waitFor(() => expect(signInWithGoogle).toHaveBeenCalledWith(back))
  })

  it.each([
    'https://evil.example/oauth/authorize?x=1',
    '//evil.example/oauth/authorize?x=1',
    '/oauth/authorize?redirect_uri=https://evil.example',
    '/\\evil.example/calendar',
    'javascript:alert(1)',
    '/calendar/../api/auth/signout',
    '/api/auth/signout',
    '/login?callbackUrl=%2Fcalendar',
  ])('ignores the callbackUrl %s and returns to the home page', async (callbackUrl) => {
    const { container } = render(await loginPage({ callbackUrl }))
    expect(container.querySelector('input[name="callbackUrl"]')).toHaveValue('/')
    fireEvent.submit(container.querySelector('form')!)
    await waitFor(() => expect(signInWithGoogle).toHaveBeenCalledWith('/'))
  })

  // The value travels in a hidden field, so the action must re-check it: a
  // forged POST can put anything there.
  it('re-checks a tampered hidden callback in the action', async () => {
    const { container } = render(await loginPage({ callbackUrl: '/oauth/authorize?x=1' }))
    const field = container.querySelector<HTMLInputElement>('input[name="callbackUrl"]')!
    field.value = 'https://evil.example/'
    fireEvent.submit(container.querySelector('form')!)
    await waitFor(() => expect(signInWithGoogle).toHaveBeenCalledWith('/'))
  })

  it.each(['//evil.example/calendar', '/api/auth/signout'])(
    'refuses %s forged into the hidden callback of a page with a good one',
    async (forged) => {
      const { container } = render(await loginPage({ callbackUrl: '/calendar' }))
      const field = container.querySelector<HTMLInputElement>('input[name="callbackUrl"]')!
      field.value = forged
      fireEvent.submit(container.querySelector('form')!)
      await waitFor(() => expect(signInWithGoogle).toHaveBeenCalledWith('/'))
    },
  )

  it('says why a sign-in failed, above the button, and keeps the way back', async () => {
    const { container } = render(
      await loginPage({ error: 'account_not_linked', callbackUrl: '/calendar' }),
    )
    const alert = screen.getByRole('alert')
    expect(alert).toHaveTextContent('with a different Google account')
    const button = screen.getByRole('button', { name: 'Continue with Google' })
    expect(alert.compareDocumentPosition(button) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(container.querySelector('input[name="callbackUrl"]')).toHaveValue('/calendar')
    expect(await axe(container)).toHaveNoViolations()
  })

  it.each([undefined, 'access_denied'])('shows no alert for the error %s', async (error) => {
    render(await loginPage({ error }))
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('sends a person who still has the second step to pass on to it', async () => {
    vi.mocked(openSession).mockResolvedValue({ session: { id: 's1' }, pending: true } as never)
    await expect(loginPage({ callbackUrl: '/calendar' })).rejects.toThrow(
      'redirect /login/verify?callbackUrl=%2Fcalendar',
    )
  })

  it('has no axe violations', async () => {
    const { container } = render(await loginPage())
    expect(await axe(container)).toHaveNoViolations()
  })
})

describe('login metadata', () => {
  it('has its own title and a full-sentence description', () => {
    expect(metadata.title).toBe('Sign in | Cybond')
    expect(metadata.description).toBe(
      'Sign in to Cybond with your Google account or a passkey. Signing in with Google shares only your name, email address and profile image, never your calendar.',
    )
  })

  it('points canonical and og:url at /login on the canonical origin', () => {
    expect(metadata.alternates?.canonical).toBe(`${ORIGIN}/login`)
    expect(metadata.openGraph?.url).toBe(`${ORIGIN}/login`)
  })
})
