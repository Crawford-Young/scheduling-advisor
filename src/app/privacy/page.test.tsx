import { render, screen, within } from '@testing-library/react'
import { axe } from 'jest-axe'
import { describe, expect, it } from 'vitest'

import PrivacyPage, { metadata } from './page'

describe('PrivacyPage', () => {
  it('renders the policy heading', () => {
    render(<PrivacyPage />)
    expect(screen.getByRole('heading', { name: /privacy policy/i, level: 1 })).toBeInTheDocument()
  })

  it('discloses Google as a third-party ad vendor', () => {
    render(<PrivacyPage />)
    // getAllByText, not getByText: both phrases appear in more than one bullet,
    // and an ancestor <li> matches alongside the text node itself.
    expect(screen.getAllByText(/third-party vendor/i).length).toBeGreaterThan(0)
    expect(screen.getAllByText(/DoubleClick/i).length).toBeGreaterThan(0)
  })

  it('links to the Google ads opt-out', () => {
    render(<PrivacyPage />)
    expect(screen.getByRole('link', { name: /ads settings/i })).toHaveAttribute(
      'href',
      'https://adssettings.google.com',
    )
  })

  it('links to the industry opt-out at aboutads.info', () => {
    render(<PrivacyPage />)
    expect(screen.getByRole('link', { name: /aboutads\.info/i }).getAttribute('href')).toMatch(
      /^https:\/\/www\.aboutads\.info/,
    )
  })

  it('says who sees ads: signed-in members without a paid plan only', () => {
    render(<PrivacyPage />)
    const advertising = screen.getByRole('heading', { name: 'Advertising' }).parentElement!
    expect(advertising.textContent).toMatch(/signed-in members without a paid plan/i)
    expect(advertising.textContent).toMatch(/paid plan see no ads/i)
    expect(advertising.textContent).toMatch(/signed-out visitors see no ads/i)
  })

  it("explains consent in the EEA, the UK and Switzerland through Google's message", () => {
    render(<PrivacyPage />)
    const advertising = screen.getByRole('heading', { name: 'Advertising' }).parentElement!
    expect(advertising.textContent).toMatch(
      /European Economic Area, the United Kingdom or Switzerland/,
    )
    expect(advertising.textContent).toMatch(/Google asks for your consent/i)
  })

  it('discloses account data and session cookies', () => {
    render(<PrivacyPage />)
    expect(screen.getAllByText(/session cookie/i).length).toBeGreaterThan(0)
    expect(screen.getAllByText(/Google account/i).length).toBeGreaterThan(0)
  })

  it('lists the time zone cookie among the cookies it sets', () => {
    render(<PrivacyPage />)
    const cookies = screen.getByRole('heading', { name: 'Cookies' }).parentElement!
    expect(within(cookies).getByText('Time zone cookie.')).toBeInTheDocument()
    expect(cookies.textContent).toMatch(/your device's time zone/i)
    expect(cookies.textContent).toMatch(/not a tracking cookie/i)
  })

  it('covers GDPR, CCPA, and data deletion', () => {
    render(<PrivacyPage />)
    expect(screen.getByRole('heading', { name: /your rights \(GDPR\)/i })).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: /your rights \(CCPA\)/i })).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: /data deletion/i })).toBeInTheDocument()
  })

  it('offers a contact address for rights requests', () => {
    render(<PrivacyPage />)
    const contacts = screen.getAllByRole('link', { name: 'hello@crawfordyoung.dev' })
    expect(contacts.length).toBeGreaterThan(0)
    expect(contacts[0]).toHaveAttribute('href', 'mailto:hello@crawfordyoung.dev')
  })

  it('links onward to the terms page', () => {
    render(<PrivacyPage />)
    expect(screen.getByRole('link', { name: /terms of service/i })).toHaveAttribute(
      'href',
      '/terms',
    )
  })

  it('has a Google user data section after Information collected', () => {
    render(<PrivacyPage />)
    const headings = screen.getAllByRole('heading', { level: 2 }).map((h) => h.textContent)
    const collected = headings.indexOf('Information collected')
    expect(collected).toBeGreaterThan(-1)
    expect(headings[collected + 1]).toBe('Google user data')
  })

  it('states the Google data commitments', () => {
    render(<PrivacyPage />)
    expect(screen.getAllByText(/one permission/i).length).toBeGreaterThan(0)
    expect(
      screen.getAllByText(/see, create, change, and delete events on Google calendars you own/i)
        .length,
    ).toBeGreaterThan(0)
    expect(document.body.textContent).not.toMatch(/see and edit events/i)
    expect(screen.getAllByText(/not used for advertising/i).length).toBeGreaterThan(0)
    expect(screen.getAllByText(/encrypted/i).length).toBeGreaterThan(0)
    expect(screen.getAllByText(/does not store copies/i).length).toBeGreaterThan(0)
    expect(screen.getAllByText(/not transferred to third parties/i).length).toBeGreaterThan(0)
    expect(screen.getAllByText(/train AI models/i).length).toBeGreaterThan(0)
  })

  it('names each Google user data disclosure: accessed, used, shared, protected, retained', () => {
    render(<PrivacyPage />)
    expect(screen.getByText('Data accessed.')).toBeInTheDocument()
    expect(screen.getByText('How it is used.')).toBeInTheDocument()
    expect(screen.getByText('Who it is shared with.')).toBeInTheDocument()
    expect(screen.getByText('Storage and protection.')).toBeInTheDocument()
    expect(screen.getByText('Retention and deletion.')).toBeInTheDocument()
  })

  it('states how long Google data is kept and how it is protected', () => {
    render(<PrivacyPage />)
    expect(screen.getAllByText(/AES-256/).length).toBeGreaterThan(0)
    expect(screen.getAllByText(/until you disconnect Google Calendar/i).length).toBeGreaterThan(0)
    expect(screen.getAllByText(/for as long as your account exists/i).length).toBeGreaterThan(0)
  })

  it('keeps Google user data out of advertising', () => {
    render(<PrivacyPage />)
    expect(
      screen.getAllByText(/never receive or use information from your Google account/i).length,
    ).toBeGreaterThan(0)
  })

  it('links the Google API Services User Data Policy for Limited Use', () => {
    render(<PrivacyPage />)
    expect(screen.getByText(/Limited Use\./)).toBeInTheDocument()
    expect(
      screen.getByRole('link', { name: 'Google API Services User Data Policy' }),
    ).toHaveAttribute('href', 'https://developers.google.com/terms/api-services-user-data-policy')
  })

  it('is effective December 4, 2026', () => {
    render(<PrivacyPage />)
    expect(screen.getByText(/Effective December 4, 2026/)).toBeInTheDocument()
  })

  it('passes axe accessibility check', async () => {
    const { container } = render(<PrivacyPage />)
    expect(await axe(container)).toHaveNoViolations()
  })
})

describe('privacy metadata', () => {
  it('keeps its title and description', () => {
    expect(metadata.title).toBe('Privacy Policy | Cybond')
    expect(metadata.description).toBe(
      'What cybond.crawfordyoung.dev collects, why, and what you can do about it.',
    )
  })

  it('points canonical and og:url at /privacy on the canonical origin', () => {
    expect(metadata.alternates?.canonical).toBe('https://cybond.crawfordyoung.dev/privacy')
    expect(metadata.openGraph?.url).toBe('https://cybond.crawfordyoung.dev/privacy')
  })
})
