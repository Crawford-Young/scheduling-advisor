import { render, screen } from '@testing-library/react'
import { renderToString } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { SessionBreadcrumb } from './session-breadcrumb'

// Local wall-clock parts, so the date param is the same in any zone.
const START = new Date(2026, 10, 30, 17, 15).toISOString()

describe('SessionBreadcrumb', () => {
  it('is a labelled breadcrumb nav ending at the session title', () => {
    render(<SessionBreadcrumb startAt={START} title="Strength" />)
    const nav = screen.getByRole('navigation', { name: 'Breadcrumb' })
    expect(nav).toHaveTextContent('Strength')
  })

  it("links back to the calendar on the session's local day", () => {
    render(<SessionBreadcrumb startAt={START} title="Strength" />)
    expect(screen.getByRole('link', { name: 'Calendar' })).toHaveAttribute(
      'href',
      '/calendar?date=2026-11-30',
    )
  })

  it('links to the plain calendar for an unscheduled event', () => {
    render(<SessionBreadcrumb startAt={null} title="Strength" />)
    expect(screen.getByRole('link', { name: 'Calendar' })).toHaveAttribute('href', '/calendar')
  })

  it('links to the plain calendar on the server, where the local day is unknown', () => {
    const html = renderToString(<SessionBreadcrumb startAt={START} title="Strength" />)
    expect(html).toContain('href="/calendar"')
    expect(html).not.toContain('date=')
    expect(html).not.toContain('week=')
  })

  it('gives the calendar link a 44px touch target (#1167)', () => {
    render(<SessionBreadcrumb startAt={START} title="Strength" />)
    expect(screen.getByRole('link', { name: 'Calendar' })).toHaveClass('min-h-11', 'min-w-11')
  })
})
