import { render, screen } from '@testing-library/react'
import { renderToString } from 'react-dom/server'
import { afterEach, describe, expect, it } from 'vitest'
import { SessionWhen } from './session-when'

// Built from local wall-clock parts, so the expected text holds in any zone.
const START = new Date(2026, 10, 30, 17, 15).toISOString()
const END = new Date(2026, 10, 30, 18, 8).toISOString()

const zone = process.env['TZ']

afterEach(() => {
  if (zone === undefined) delete process.env['TZ']
  else process.env['TZ'] = zone
})

describe('SessionWhen', () => {
  it('renders the local day and time range in 24-hour form', () => {
    render(<SessionWhen startAt={START} endAt={END} allDay={false} use24h />)
    expect(screen.getByText('Mon 30 Nov · 17:15–18:08')).toBeInTheDocument()
  })

  it('renders 12-hour times when use24h is off', () => {
    render(<SessionWhen startAt={START} endAt={END} allDay={false} use24h={false} />)
    expect(screen.getByText('Mon 30 Nov · 5:15 PM–6:08 PM')).toBeInTheDocument()
  })

  it('renders the start alone when there is no end', () => {
    render(<SessionWhen startAt={START} endAt={null} allDay={false} use24h />)
    expect(screen.getByText('Mon 30 Nov · 17:15')).toBeInTheDocument()
  })

  it('gives an all-day event made in another zone its own day', () => {
    process.env['TZ'] = 'America/Chicago'
    // January 5 in New York.
    render(
      <SessionWhen
        startAt="2027-01-05T05:00:00.000Z"
        endAt="2027-01-06T04:59:00.000Z"
        allDay
        use24h
      />,
    )
    expect(screen.getByText('Tue 5 Jan · All day')).toBeInTheDocument()
  })

  it('renders no time text on the server, where the viewer zone is unknown', () => {
    const html = renderToString(<SessionWhen startAt={START} endAt={END} allDay={false} use24h />)
    expect(html).not.toContain('17:15')
    expect(html).not.toContain('Nov')
  })

  it('renders nothing for an unscheduled event', () => {
    const { container } = render(<SessionWhen startAt={null} endAt={null} allDay={false} use24h />)
    expect(container).toBeEmptyDOMElement()
  })
})
