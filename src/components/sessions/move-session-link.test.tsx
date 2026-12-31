import { render, screen } from '@testing-library/react'
import { axe } from 'jest-axe'
import { renderToString } from 'react-dom/server'
import { afterEach, describe, expect, it } from 'vitest'
import { MoveSessionLink } from './move-session-link'

// Local wall-clock parts, so the date param is the same in any zone.
const START = new Date(2026, 10, 30, 23, 45).toISOString()
const LINK = { name: 'Move this session' }

const TZ_BEFORE = process.env['TZ']

afterEach(() => {
  process.env['TZ'] = TZ_BEFORE
})

describe('MoveSessionLink', () => {
  it("opens the calendar on the session's local day and names the session", () => {
    render(<MoveSessionLink eventId="evt-1" startAt={START} endAt={null} allDay={false} />)
    expect(screen.getByRole('link', LINK)).toHaveAttribute(
      'href',
      '/calendar?date=2026-11-30&event=evt-1',
    )
  })

  it('opens the own day of an all-day event made in another zone', () => {
    process.env['TZ'] = 'America/Chicago'
    // January 5 in New York.
    render(
      <MoveSessionLink
        eventId="evt-1"
        startAt="2027-01-05T05:00:00.000Z"
        endAt="2027-01-06T04:59:00.000Z"
        allDay
      />,
    )
    expect(screen.getByRole('link', LINK)).toHaveAttribute(
      'href',
      '/calendar?date=2027-01-05&event=evt-1',
    )
  })

  it('names no day on the server, where the local one is unknown', () => {
    const html = renderToString(
      <MoveSessionLink eventId="evt-1" startAt={START} endAt={null} allDay={false} />,
    )
    expect(html).toContain('href="/calendar?event=evt-1"')
    expect(html).not.toContain('date=')
  })

  it('reads "Move", in a 44px touch target', () => {
    render(<MoveSessionLink eventId="evt-1" startAt={START} endAt={null} allDay={false} />)
    const link = screen.getByRole('link', LINK)
    expect(link).toHaveTextContent(/^Move/)
    expect(link).toHaveClass('min-h-11', 'min-w-11')
  })

  it('has no axe violations', async () => {
    const { container } = render(
      <MoveSessionLink eventId="evt-1" startAt={START} endAt={null} allDay={false} />,
    )
    expect(await axe(container)).toHaveNoViolations()
  })
})
