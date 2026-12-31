import { render, screen } from '@testing-library/react'
import { renderToString } from 'react-dom/server'
import { afterEach, describe, expect, it } from 'vitest'
import { SessionBreadcrumb } from './session-breadcrumb'

// Local wall-clock parts, so the date param is the same in any zone.
const START = new Date(2026, 10, 30, 17, 15).toISOString()

const TZ_BEFORE = process.env['TZ']

afterEach(() => {
  process.env['TZ'] = TZ_BEFORE
})

describe('SessionBreadcrumb', () => {
  it('is a labelled breadcrumb nav ending at the session title', () => {
    render(<SessionBreadcrumb startAt={START} endAt={null} allDay={false} title="Strength" />)
    const nav = screen.getByRole('navigation', { name: 'Breadcrumb' })
    expect(nav).toHaveTextContent('Strength')
  })

  it("links back to the calendar on the session's local day", () => {
    render(<SessionBreadcrumb startAt={START} endAt={null} allDay={false} title="Strength" />)
    expect(screen.getByRole('link', { name: 'Calendar' })).toHaveAttribute(
      'href',
      '/calendar?date=2026-11-30',
    )
  })

  it('opens the own day of an all-day event made in another zone', () => {
    process.env['TZ'] = 'America/Chicago'
    // January 5 in New York.
    render(
      <SessionBreadcrumb
        title="Strength"
        startAt="2027-01-05T05:00:00.000Z"
        endAt="2027-01-06T04:59:00.000Z"
        allDay
      />,
    )
    expect(screen.getByRole('link', { name: 'Calendar' })).toHaveAttribute(
      'href',
      '/calendar?date=2027-01-05',
    )
  })

  it('links to the plain calendar for an unscheduled event', () => {
    render(<SessionBreadcrumb startAt={null} endAt={null} allDay={false} title="Strength" />)
    expect(screen.getByRole('link', { name: 'Calendar' })).toHaveAttribute('href', '/calendar')
  })

  it('links to the plain calendar on the server, where the local day is unknown', () => {
    const html = renderToString(
      <SessionBreadcrumb startAt={START} endAt={null} allDay={false} title="Strength" />,
    )
    expect(html).toContain('href="/calendar"')
    expect(html).not.toContain('date=')
    expect(html).not.toContain('week=')
  })

  it('gives the calendar link a 44px touch target (#1167)', () => {
    render(<SessionBreadcrumb startAt={START} endAt={null} allDay={false} title="Strength" />)
    expect(screen.getByRole('link', { name: 'Calendar' })).toHaveClass('min-h-11', 'min-w-11')
  })
})
