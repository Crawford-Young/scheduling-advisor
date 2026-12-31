import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { axe } from 'jest-axe'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { auth, signIn, signOut } from '@/auth'
import { ensureDefaultUsername } from '@/server/default-username'

import LoginPage, { metadata } from './page'

// next-auth's chain resolves its own nested `next/server` and fails under vitest.
vi.mock('@/auth', () => ({ auth: vi.fn(), signIn: vi.fn(), signOut: vi.fn() }))
vi.mock('@/server/default-username', () => ({ ensureDefaultUsername: vi.fn() }))

const USER_ID = 'user-1'
const SIGNED_IN_AS = (name: string): string =>
  `You're signed in as ${name}. Sign out first to use another Google account.`

/** `auth()` as the page sees it: a session for this person, or none. */
function signedIn(user: { readonly name?: string | null; readonly email?: string }): void {
  vi.mocked(auth).mockResolvedValue({
    user: { id: USER_ID, ...user },
    expires: '2099-01-01T00:00:00.000Z',
  } as never)
}

const ORIGIN = 'https://cybond.crawfordyoung.dev'

async function loginPage(
  searchParams: Record<string, string | string[] | undefined> = {},
): Promise<React.JSX.Element> {
  return LoginPage({ searchParams: Promise.resolve(searchParams) })
}

describe('LoginPage', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(auth).mockResolvedValue(null as never)
  })

  it('shows the app name, the tagline and the Google sign-in button', async () => {
    render(await loginPage())
    expect(screen.getByRole('heading', { level: 1, name: 'Cybond' })).toBeInTheDocument()
    expect(screen.getByText('A calendar that plans around you.')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Continue with Google' })).toBeInTheDocument()
  })

  // dvh, not vh: on phones 100vh is the viewport with the browser toolbar
  // hidden, so a min-h-screen page always scrolls a little.
  it('fills the dynamic viewport height, not the toolbar-hidden 100vh', async () => {
    render(await loginPage())
    const tokens = screen.getByRole('main').className.split(/\s+/)
    expect(tokens).toContain('min-h-dvh')
    expect(tokens).not.toContain('min-h-screen')
  })

  // Where Settings → Delete account ends.
  describe('after an account was deleted', () => {
    const DELETED = 'Your account is deleted.'

    it('says so to a signed-out visitor, beside the sign-in button', async () => {
      const { container } = render(await loginPage({ account: 'deleted' }))
      expect(screen.getByRole('status')).toHaveTextContent(DELETED)
      expect(screen.getByRole('button', { name: 'Continue with Google' })).toBeInTheDocument()
      expect(await axe(container)).toHaveNoViolations()
    })

    it('does not say so to someone signed in, or on any other visit', async () => {
      const { unmount } = render(await loginPage({ account: 'other' }))
      expect(screen.queryByText(DELETED)).toBeNull()
      unmount()
      signedIn({ name: 'Ada' })
      render(await loginPage({ account: 'deleted' }))
      expect(screen.queryByText(DELETED)).toBeNull()
    })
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
    await waitFor(() => expect(signIn).toHaveBeenCalledWith('google', { redirectTo: '/' }))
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
    await waitFor(() => expect(signIn).toHaveBeenCalledWith('google', { redirectTo: back }))
  })

  it('returns to the OAuth authorize URL it was sent from', async () => {
    const back = '/oauth/authorize?client_id=dcr_abc&redirect_uri=https%3A%2F%2Fclaude.ai%2Fcb'
    const { container } = render(await loginPage({ callbackUrl: back }))
    fireEvent.submit(container.querySelector('form')!)
    await waitFor(() => expect(signIn).toHaveBeenCalledWith('google', { redirectTo: back }))
  })

  // "Not you?" on the consent page: a browser with one Google account would
  // otherwise sign the same person straight back in.
  it('asks Google which account to use after "Not you?"', async () => {
    const back = '/oauth/authorize?client_id=dcr_abc'
    const { container } = render(await loginPage({ callbackUrl: back, account: 'choose' }))
    fireEvent.submit(container.querySelector('form')!)
    await waitFor(() =>
      expect(signIn).toHaveBeenCalledWith(
        'google',
        { redirectTo: back },
        { prompt: 'select_account' },
      ),
    )
  })

  it.each(['deleted', 'CHOOSE', 'consent'])('asks nothing more for account=%s', async (account) => {
    const { container } = render(await loginPage({ account }))
    fireEvent.submit(container.querySelector('form')!)
    await waitFor(() => expect(signIn).toHaveBeenCalledWith('google', { redirectTo: '/' }))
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
    await waitFor(() => expect(signIn).toHaveBeenCalledWith('google', { redirectTo: '/' }))
  })

  // The value travels in a hidden field, so the action must re-check it: a
  // forged POST can put anything there.
  it('re-checks a tampered hidden callback in the action', async () => {
    const { container } = render(await loginPage({ callbackUrl: '/oauth/authorize?x=1' }))
    const field = container.querySelector<HTMLInputElement>('input[name="callbackUrl"]')!
    field.value = 'https://evil.example/'
    fireEvent.submit(container.querySelector('form')!)
    await waitFor(() => expect(signIn).toHaveBeenCalledWith('google', { redirectTo: '/' }))
  })

  it.each(['//evil.example/calendar', '/api/auth/signout'])(
    'refuses %s forged into the hidden callback of a page with a good one',
    async (forged) => {
      const { container } = render(await loginPage({ callbackUrl: '/calendar' }))
      const field = container.querySelector<HTMLInputElement>('input[name="callbackUrl"]')!
      field.value = forged
      fireEvent.submit(container.querySelector('form')!)
      await waitFor(() => expect(signIn).toHaveBeenCalledWith('google', { redirectTo: '/' }))
    },
  )

  it('has no axe violations', async () => {
    const { container } = render(await loginPage())
    expect(await axe(container)).toHaveNoViolations()
  })
})

// One Google account per person at sign-in (docs/agents/auth-and-google.md):
// someone already signed in is offered the app and a sign-out, never Google.
describe('LoginPage for someone signed in', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(ensureDefaultUsername).mockReset()
  })

  it('shows Continue and Sign out instead of the Google button', async () => {
    signedIn({ name: 'Maya Lin', email: 'maya@example.test' })
    render(await loginPage())
    expect(screen.getByText(SIGNED_IN_AS('Maya Lin'))).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Continue' })).toHaveAttribute('href', '/')
    expect(screen.getByRole('button', { name: 'Sign out' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Continue with Google' })).toBeNull()
  })

  it('names the person by display name, never by email', async () => {
    signedIn({ name: 'Maya Lin', email: 'maya@example.test' })
    const { container } = render(await loginPage())
    expect(container.textContent).not.toContain('maya@example.test')
  })

  it('names the person by username when there is no display name', async () => {
    signedIn({ name: null, email: 'maya@example.test' })
    vi.mocked(ensureDefaultUsername).mockResolvedValue('maya_4821')
    render(await loginPage())
    expect(screen.getByText(SIGNED_IN_AS('maya_4821'))).toBeInTheDocument()
    expect(ensureDefaultUsername).toHaveBeenCalledWith(USER_ID)
  })

  it('names the person by username when the display name is only spaces', async () => {
    signedIn({ name: '   ', email: 'maya@example.test' })
    vi.mocked(ensureDefaultUsername).mockResolvedValue('maya_4821')
    const { container } = render(await loginPage())
    expect(screen.getByText(SIGNED_IN_AS('maya_4821'))).toBeInTheDocument()
    expect(container.textContent).not.toContain('maya@example.test')
  })

  it('trims the display name', async () => {
    signedIn({ name: '  Maya Lin \t' })
    render(await loginPage())
    expect(screen.getByText(SIGNED_IN_AS('Maya Lin'))).toBeInTheDocument()
    expect(ensureDefaultUsername).not.toHaveBeenCalled()
  })

  // A name can be one 50-character word; at phone width it must wrap, not
  // overflow. A centred flex item sizes to its longest word, so the line takes
  // the column's width for the break to happen (the browser check is in
  // tests/e2e/signed-in/login-signed-in.spec.ts).
  it('breaks a name too long for the line', async () => {
    signedIn({ name: 'M'.repeat(50) })
    render(await loginPage())
    expect(screen.getByText(SIGNED_IN_AS('M'.repeat(50)))).toHaveClass('w-full', 'wrap-break-word')
  })

  it('offers Google again when the session has no person behind it', async () => {
    signedIn({ name: null })
    vi.mocked(ensureDefaultUsername).mockResolvedValue(null)
    render(await loginPage())
    expect(screen.getByRole('button', { name: 'Continue with Google' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Sign out' })).toBeNull()
  })

  it('continues to the page it was sent from, checked like the sign-in target', async () => {
    signedIn({ name: 'Maya Lin' })
    render(await loginPage({ callbackUrl: '/calendar?view=week' }))
    expect(screen.getByRole('link', { name: 'Continue' })).toHaveAttribute(
      'href',
      '/calendar?view=week',
    )
  })

  it('continues to the home page from a refused callbackUrl', async () => {
    signedIn({ name: 'Maya Lin' })
    render(await loginPage({ callbackUrl: 'https://evil.example/' }))
    expect(screen.getByRole('link', { name: 'Continue' })).toHaveAttribute('href', '/')
  })

  it('signs out back to /login', async () => {
    signedIn({ name: 'Maya Lin' })
    render(await loginPage())
    fireEvent.click(screen.getByRole('button', { name: 'Sign out' }))
    await waitFor(() => expect(signOut).toHaveBeenCalledWith({ redirectTo: '/login' }))
    expect(signIn).not.toHaveBeenCalled()
  })

  it('after a calendar connect used another account, says only to connect the sign-in one', async () => {
    signedIn({ name: 'Maya Lin' })
    render(await loginPage({ google: 'connect' }))
    expect(screen.getByRole('status')).toHaveTextContent(
      /^Connect the Google account you sign in with\.$/,
    )
    expect(screen.queryByText(SIGNED_IN_AS('Maya Lin'))).toBeNull()
    expect(screen.queryByText(/Sign out first/)).toBeNull()
    expect(screen.getByRole('button', { name: 'Sign out' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Continue with Google' })).toBeNull()
  })

  it('after a calendar connect, continues back to Settings, where the connect is', async () => {
    signedIn({ name: 'Maya Lin' })
    render(await loginPage({ google: 'connect', callbackUrl: '/calendar' }))
    expect(screen.getByRole('link', { name: 'Continue' })).toHaveAttribute('href', '/settings')
  })

  it('says nothing about connecting otherwise', async () => {
    signedIn({ name: 'Maya Lin' })
    render(await loginPage())
    expect(screen.queryByText('Connect the Google account you sign in with.')).toBeNull()
  })

  it('has no axe violations, with and without the connect message', async () => {
    signedIn({ name: 'Maya Lin' })
    const plain = render(await loginPage())
    expect(await axe(plain.container)).toHaveNoViolations()
    plain.unmount()
    const connect = render(await loginPage({ google: 'connect' }))
    expect(await axe(connect.container)).toHaveNoViolations()
  })
})

describe('login metadata', () => {
  it('has its own title and a full-sentence description', () => {
    expect(metadata.title).toBe('Sign in | Cybond')
    expect(metadata.description).toBe(
      'Sign in to Cybond with your Google account. Signing in shares only your name, email address and profile image, never your calendar.',
    )
  })

  it('points canonical and og:url at /login on the canonical origin', () => {
    expect(metadata.alternates?.canonical).toBe(`${ORIGIN}/login`)
    expect(metadata.openGraph?.url).toBe(`${ORIGIN}/login`)
  })
})
