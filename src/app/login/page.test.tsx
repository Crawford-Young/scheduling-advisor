import { fireEvent, render, screen, waitFor } from '@testing-library/react'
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
    expect(screen.getByText('Bond to what matters.')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Continue with Google' })).toBeInTheDocument()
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
