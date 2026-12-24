import { render, screen, within } from '@testing-library/react'
import { axe } from 'jest-axe'
import { describe, expect, it } from 'vitest'

import { PublicHome } from '@/components/home/public-home'

function renderHome() {
  return render(<PublicHome />)
}

function googleSection(): HTMLElement {
  const heading = screen.getByRole('heading', { level: 2, name: /google calendar/i })
  return (heading.closest('section') ?? heading.parentElement) as HTMLElement
}

describe('PublicHome', () => {
  it('renders a main landmark with the Cybond h1', () => {
    renderHome()
    const main = screen.getByRole('main')
    expect(within(main).getByRole('heading', { level: 1, name: 'Cybond' })).toBeInTheDocument()
  })

  // dvh, not vh: on phones 100vh is the viewport with the browser toolbar
  // hidden, so a min-h-screen page always scrolls a little.
  it('fills the dynamic viewport height, not the toolbar-hidden 100vh', () => {
    renderHome()
    const tokens = screen.getByRole('main').className.split(/\s+/)
    expect(tokens).toContain('min-h-dvh')
    expect(tokens).not.toContain('min-h-screen')
  })

  it('has a Google Calendar h2', () => {
    renderHome()
    expect(screen.getByRole('heading', { level: 2, name: /google calendar/i })).toBeInTheDocument()
  })

  it('says sign-in asks only for name, email address and profile image', () => {
    renderHome()
    expect(screen.getAllByText(/name, email address and profile image/i).length).toBeGreaterThan(0)
  })

  it('says connecting Google Calendar is optional and separate from sign-in', () => {
    renderHome()
    expect(screen.getAllByText(/optional/i).length).toBeGreaterThan(0)
    expect(screen.getAllByText(/separate/i).length).toBeGreaterThan(0)
  })

  it('names the owned-calendars events permission for the connection and never mentions free/busy', () => {
    renderHome()
    expect(
      screen.getAllByText(/see, create, change, and delete events on google calendars you own/i)
        .length,
    ).toBeGreaterThan(0)
    expect(document.body.textContent).not.toMatch(/see and edit events/i)
    expect(document.body.textContent).not.toMatch(/free\s*\/?\s*busy|exactly two/i)
  })

  it('no longer claims one permission or that Cybond never copies calendar events', () => {
    renderHome()
    const text = document.body.textContent
    expect(text).not.toMatch(/one permission/i)
    expect(text).not.toMatch(/does not copy/i)
    expect(text).not.toMatch(/does not store copies/i)
    expect(text).not.toMatch(/hourly|every hour/i)
  })

  it('describes the optional import: two read-only permissions, picked calendars, private events', () => {
    renderHome()
    const text = googleSection().textContent
    expect(text).toMatch(/importing events from google calendar is a further option/i)
    expect(text).toMatch(/two more permissions, both read-only/i)
    expect(text).toMatch(/view events on all your calendars/i)
    expect(text).toMatch(/see the list of google calendars you're subscribed to/i)
    expect(text).toMatch(/copies the events of the calendars you pick/i)
    expect(text).toMatch(/title, time, location and description/i)
    expect(text).toMatch(/as your own private events/i)
  })

  it('says disconnecting stops the import and offers keep or remove', () => {
    renderHome()
    const text = googleSection().textContent
    expect(text).toMatch(/stops the import/i)
    expect(text).toMatch(/keep the imported events or remove the upcoming ones/i)
  })

  it('points to the privacy page for the details', () => {
    renderHome()
    expect(googleSection().textContent).toMatch(/the privacy page linked below has the details/i)
  })

  it('says tokens are encrypted', () => {
    renderHome()
    expect(screen.getAllByText(/encrypted/i).length).toBeGreaterThan(0)
  })

  it('says Google Calendar data is not sold and not used for advertising', () => {
    renderHome()
    expect(screen.getAllByText(/not sold/i).length).toBeGreaterThan(0)
    expect(screen.getAllByText(/not used for advertising/i).length).toBeGreaterThan(0)
  })

  it('explains disconnecting from Settings revokes the grant and deletes tokens', () => {
    renderHome()
    expect(screen.getAllByText(/settings/i).length).toBeGreaterThan(0)
    expect(screen.getAllByText(/revokes/i).length).toBeGreaterThan(0)
    expect(screen.getAllByText(/deletes/i).length).toBeGreaterThan(0)
    expect(screen.getByText(/unless another Cybond account still has the same/)).toBeInTheDocument()
  })

  it('keeps the Google Calendar disclosure inside its own section', () => {
    renderHome()
    const section = googleSection()
    expect(within(section).getAllByText(/encrypted/i).length).toBeGreaterThan(0)
  })

  it('links to sign in, privacy and terms', () => {
    renderHome()
    expect(screen.getByRole('link', { name: /sign in/i })).toHaveAttribute('href', '/login')
    expect(screen.getByRole('link', { name: /privacy/i })).toHaveAttribute('href', '/privacy')
    expect(screen.getByRole('link', { name: /terms/i })).toHaveAttribute('href', '/terms')
  })

  it('contains no pricing, plan, subscription or roadmap copy', () => {
    const { container } = renderHome()
    const text = container.textContent ?? ''
    expect(text).not.toMatch(/\$\s?\d/)
    expect(text).not.toMatch(/pricing|subscription|roadmap|\bplans?\b|\btiers?\b/i)
  })

  it('passes axe accessibility check', async () => {
    const { container } = renderHome()
    expect(await axe(container)).toHaveNoViolations()
  })
})
