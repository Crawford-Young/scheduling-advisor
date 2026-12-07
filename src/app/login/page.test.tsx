import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { axe } from 'jest-axe'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { signIn } from '@/auth'

import LoginPage, { metadata } from './page'

// next-auth's chain resolves its own nested `next/server` and fails under vitest.
vi.mock('@/auth', () => ({ signIn: vi.fn() }))

const ORIGIN = 'https://cybond.crawfordyoung.dev'

describe('LoginPage', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('shows the app name, the tagline and the Google sign-in button', () => {
    render(<LoginPage />)
    expect(screen.getByRole('heading', { level: 1, name: 'Cybond' })).toBeInTheDocument()
    expect(screen.getByText('A calendar that plans around you.')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Continue with Google' })).toBeInTheDocument()
  })

  // dvh, not vh: on phones 100vh is the viewport with the browser toolbar
  // hidden, so a min-h-screen page always scrolls a little.
  it('fills the dynamic viewport height, not the toolbar-hidden 100vh', () => {
    render(<LoginPage />)
    const tokens = screen.getByRole('main').className.split(/\s+/)
    expect(tokens).toContain('min-h-dvh')
    expect(tokens).not.toContain('min-h-screen')
  })

  // cybond-specs#16: the page says what the app is before asking for anything.
  it('shows the brand crest beside the wordmark', () => {
    const { container } = render(<LoginPage />)
    expect(container.querySelectorAll('svg [data-crest-lobe]')).toHaveLength(4)
  })

  it('says in one sentence what the app does', () => {
    render(<LoginPage />)
    expect(
      screen.getByText('Tell Cy your habits and goals, and Cy finds time for them in your week.'),
    ).toBeInTheDocument()
  })

  it('lists three things the app does', () => {
    render(<LoginPage />)
    const list = screen.getByRole('list', { name: 'What Cybond does' })
    const items = within(list).getAllByRole('listitem')
    expect(items.map((item) => item.textContent)).toEqual([
      'Plans your week around your fixed events',
      'Habits with weekly targets; friends see only what you share',
      'Reminders on your phone',
    ])
  })

  it('explains the product before the Google button', () => {
    render(<LoginPage />)
    const list = screen.getByRole('list', { name: 'What Cybond does' })
    const button = screen.getByRole('button', { name: 'Continue with Google' })
    expect(list.compareDocumentPosition(button) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  // Sign-in is identity-only (openid email profile); calendar access is the
  // separate connect flow (docs/agents/auth-and-google.md).
  it('says calendar access is asked only when the calendar is connected', () => {
    render(<LoginPage />)
    expect(
      screen.getByText(
        'Signing in shares your name, email address and profile photo. Google asks about your calendar only if you connect it later.',
      ),
    ).toBeInTheDocument()
  })

  it('links to both policy pages', () => {
    render(<LoginPage />)
    expect(screen.getByRole('link', { name: 'Privacy' })).toHaveAttribute('href', '/privacy')
    expect(screen.getByRole('link', { name: 'Terms' })).toHaveAttribute('href', '/terms')
  })

  // The served HTML is what a visitor without JavaScript (or a crawler that
  // reads the raw page) gets: no block may start hidden and wait for a script.
  it('renders no element in a hidden initial state', () => {
    const { container } = render(<LoginPage />)
    expect(container.querySelectorAll('[style*="opacity"]')).toHaveLength(0)
  })

  it('signs in with Google and returns to the home page', async () => {
    const { container } = render(<LoginPage />)
    fireEvent.submit(container.querySelector('form')!)
    await waitFor(() => expect(signIn).toHaveBeenCalledWith('google', { redirectTo: '/' }))
  })

  it('has no axe violations', async () => {
    const { container } = render(<LoginPage />)
    expect(await axe(container)).toHaveNoViolations()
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
