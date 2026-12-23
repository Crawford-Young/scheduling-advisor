import { render, screen } from '@testing-library/react'
import { axe } from 'jest-axe'
import { describe, expect, it } from 'vitest'

import TermsPage, { metadata } from './page'

describe('TermsPage', () => {
  it('renders the terms heading', () => {
    render(<TermsPage />)
    expect(screen.getByRole('heading', { name: /terms of service/i, level: 1 })).toBeInTheDocument()
  })

  it('covers acceptable use, termination, warranty, and governing law', () => {
    render(<TermsPage />)
    expect(screen.getByRole('heading', { name: /acceptable use/i })).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: /termination/i })).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: /no warranty/i })).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: /governing law/i })).toBeInTheDocument()
  })

  it('describes an account without naming one way to sign in', () => {
    render(<TermsPage />)
    const account = screen.getByRole('heading', { name: 'Your account' }).parentElement!
    expect(account.textContent).toContain('An account is created the first time you sign in.')
    expect(account.textContent).toContain('the Google account or email inbox you sign in with')
  })

  it('links back to the privacy policy', () => {
    render(<TermsPage />)
    expect(screen.getByRole('link', { name: /privacy policy/i })).toHaveAttribute(
      'href',
      '/privacy',
    )
  })

  it('offers a contact address', () => {
    render(<TermsPage />)
    const contacts = screen.getAllByRole('link', { name: 'hello@crawfordyoung.dev' })
    expect(contacts.length).toBeGreaterThan(0)
    expect(contacts[0]).toHaveAttribute('href', 'mailto:hello@crawfordyoung.dev')
  })

  it('passes axe accessibility check', async () => {
    const { container } = render(<TermsPage />)
    expect(await axe(container)).toHaveNoViolations()
  })
})

describe('terms metadata', () => {
  it('keeps its title and description', () => {
    expect(metadata.title).toBe('Terms of Service | Cybond')
    expect(metadata.description).toBe(
      'The terms you agree to when you use cybond.crawfordyoung.dev.',
    )
  })

  it('points canonical and og:url at /terms on the canonical origin', () => {
    expect(metadata.alternates?.canonical).toBe('https://cybond.crawfordyoung.dev/terms')
    expect(metadata.openGraph?.url).toBe('https://cybond.crawfordyoung.dev/terms')
  })
})
