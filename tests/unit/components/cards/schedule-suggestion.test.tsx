import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { axe } from 'jest-axe'
import { http, HttpResponse } from 'msw'
import { server } from '../../../mocks/server'
import {
  ScheduleSuggestion,
  scheduleSuggestionPropsSchema,
} from '@/components/cards/schedule-suggestion'

const mockConnect = vi.hoisted(() => vi.fn())
vi.mock('@/server/actions/google-calendar', () => ({ connectGoogleCalendar: mockConnect }))
vi.mock('next/navigation', () => ({ usePathname: () => '/chat/abc' }))
// The real module but for the navigation itself, which a test must not run.
const mockRedirectToLogin = vi.hoisted(() => vi.fn())
vi.mock('@/lib/login-callback', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/login-callback')>()),
  redirectToLogin: mockRedirectToLogin,
}))

const baseProps = {
  taskId: '550e8400-e29b-41d4-a716-446655440000',
  taskTitle: 'Run 5k',
  slots: [
    { start: '2026-05-01T07:00:00Z', end: '2026-05-01T08:00:00Z', label: 'Thu 7:00â€“8:00 AM' },
    { start: '2026-05-02T07:00:00Z', end: '2026-05-02T08:00:00Z', label: 'Fri 7:00â€“8:00 AM' },
  ],
}

describe('ScheduleSuggestion', () => {
  beforeEach(() => vi.clearAllMocks())

  it('renders task title and slots', () => {
    render(<ScheduleSuggestion {...baseProps} />)
    expect(screen.getByText(/Run 5k/)).toBeInTheDocument()
    expect(screen.getByText('Thu 7:00â€“8:00 AM')).toBeInTheDocument()
    expect(screen.getByText('Fri 7:00â€“8:00 AM')).toBeInTheDocument()
  })

  it('removes slot from view when Skip clicked', async () => {
    render(<ScheduleSuggestion {...baseProps} />)
    const skipButtons = screen.getAllByText('Skip')
    await userEvent.click(skipButtons[0]!)
    expect(screen.queryByText('Thu 7:00â€“8:00 AM')).not.toBeInTheDocument()
    expect(screen.getByText('Fri 7:00â€“8:00 AM')).toBeInTheDocument()
  })

  it('calls POST /api/calendar/events when Accept clicked', async () => {
    render(<ScheduleSuggestion {...baseProps} />)
    await userEvent.click(screen.getAllByText('Accept')[0]!)
    expect(await screen.findByText(/Scheduled/)).toBeInTheDocument()
  })

  it('shows success message after accepting', async () => {
    render(<ScheduleSuggestion {...baseProps} />)
    await userEvent.click(screen.getAllByText('Accept')[0]!)
    expect(await screen.findByText(/Scheduled/)).toBeInTheDocument()
  })

  // The clicked Accept unmounts with the slot list, so the outcome is spoken
  // as a status, in the success text tone (4.5:1 in both themes).
  it('announces the accepted slot as a status in the success text tone', async () => {
    render(<ScheduleSuggestion {...baseProps} />)
    await userEvent.click(screen.getAllByText('Accept')[0]!)
    const status = await screen.findByRole('status')
    expect(status).toHaveTextContent('Scheduled! Added to your calendar.')
    expect(status).toHaveClass('text-success-text')
  })

  it('does not set accepted when fetch fails', async () => {
    server.use(http.post('/api/calendar/events', () => HttpResponse.json({}, { status: 500 })))
    render(<ScheduleSuggestion {...baseProps} />)
    await userEvent.click(screen.getAllByText('Accept')[0]!)
    expect(screen.queryByText(/Scheduled/)).not.toBeInTheDocument()
  })

  it('shows connect prompt when accept returns 403 calendar_not_connected', async () => {
    server.use(
      http.post('/api/calendar/events', () =>
        HttpResponse.json({ error: 'calendar_not_connected' }, { status: 403 }),
      ),
    )
    render(<ScheduleSuggestion {...baseProps} />)
    await userEvent.click(screen.getAllByRole('button', { name: 'Accept' })[0]!)
    expect(await screen.findByText('Connect Google Calendar to add events.')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Connect Google Calendar' }))
    expect(mockConnect).toHaveBeenCalledWith('/chat/abc')
  })

  it('shows an inline error, not the server text, when accepting fails with a 500', async () => {
    server.use(
      http.post('/api/calendar/events', () =>
        HttpResponse.json({ error: 'Failed to create event' }, { status: 500 }),
      ),
    )
    render(<ScheduleSuggestion {...baseProps} />)
    await userEvent.click(screen.getAllByRole('button', { name: 'Accept' })[0]!)
    expect(await screen.findByRole('alert')).toHaveTextContent(
      "Couldn't add that slot to your calendar. Try again.",
    )
    expect(screen.getByRole('alert')).toHaveClass('text-destructive-text')
    expect(screen.queryByText(/Failed to create event/)).not.toBeInTheDocument()
    // The slots stay so the person can retry.
    expect(screen.getAllByRole('button', { name: 'Accept' })).toHaveLength(2)
  })

  // #461: the proxy answers a signed-out call with 401; "Try again" could
  // never work, so the person is sent to sign in and comes back to this page.
  it('sends a signed-out person to sign in when accepting answers 401', async () => {
    server.use(
      http.post('/api/calendar/events', () =>
        HttpResponse.json({ error: 'Unauthorized' }, { status: 401 }),
      ),
    )
    render(<ScheduleSuggestion {...baseProps} />)
    await userEvent.click(screen.getAllByRole('button', { name: 'Accept' })[0]!)
    await vi.waitFor(() => expect(mockRedirectToLogin).toHaveBeenCalledExactlyOnceWith())
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(screen.queryByText(/Scheduled/)).not.toBeInTheDocument()
  })

  it.each([403, 500])('does not send a signed-in person to sign in on a %i', async (status) => {
    server.use(
      http.post('/api/calendar/events', () => HttpResponse.json({ error: 'nope' }, { status })),
    )
    render(<ScheduleSuggestion {...baseProps} />)
    await userEvent.click(screen.getAllByRole('button', { name: 'Accept' })[0]!)
    expect(await screen.findByRole('alert')).toBeInTheDocument()
    expect(mockRedirectToLogin).not.toHaveBeenCalled()
  })

  it('shows the inline error on a 403 that is not calendar_not_connected', async () => {
    server.use(
      http.post('/api/calendar/events', () =>
        HttpResponse.json({ error: 'rate_limited' }, { status: 403 }),
      ),
    )
    render(<ScheduleSuggestion {...baseProps} />)
    await userEvent.click(screen.getAllByRole('button', { name: 'Accept' })[0]!)
    expect(await screen.findByRole('alert')).toHaveTextContent(
      "Couldn't add that slot to your calendar. Try again.",
    )
  })

  it('shows the inline error when the request itself fails', async () => {
    server.use(http.post('/api/calendar/events', () => HttpResponse.error()))
    render(<ScheduleSuggestion {...baseProps} />)
    await userEvent.click(screen.getAllByRole('button', { name: 'Accept' })[0]!)
    expect(await screen.findByRole('alert')).toHaveTextContent(
      "Couldn't add that slot to your calendar. Try again.",
    )
  })

  it('clears the inline error once a retry succeeds', async () => {
    server.use(
      http.post(
        '/api/calendar/events',
        () => HttpResponse.json({ error: 'Failed to create event' }, { status: 500 }),
        { once: true },
      ),
    )
    render(<ScheduleSuggestion {...baseProps} />)
    await userEvent.click(screen.getAllByRole('button', { name: 'Accept' })[0]!)
    expect(await screen.findByRole('alert')).toHaveTextContent(/Couldn't add that slot/)
    await userEvent.click(screen.getAllByRole('button', { name: 'Accept' })[0]!)
    expect(await screen.findByText(/Scheduled/)).toBeInTheDocument()
    expect(screen.queryByText(/Couldn't add that slot/)).not.toBeInTheDocument()
  })

  it('does not show the inline error on the calendar_not_connected 403', async () => {
    server.use(
      http.post('/api/calendar/events', () =>
        HttpResponse.json({ error: 'calendar_not_connected' }, { status: 403 }),
      ),
    )
    render(<ScheduleSuggestion {...baseProps} />)
    await userEvent.click(screen.getAllByRole('button', { name: 'Accept' })[0]!)
    expect(await screen.findByText('Connect Google Calendar to add events.')).toBeInTheDocument()
    expect(screen.queryByText(/Couldn't add that slot/)).not.toBeInTheDocument()
  })

  it('does NOT show connect prompt on generic 500', async () => {
    server.use(
      http.post('/api/calendar/events', () =>
        HttpResponse.json({ error: 'Failed to create event' }, { status: 500 }),
      ),
    )
    render(<ScheduleSuggestion {...baseProps} />)
    await userEvent.click(screen.getAllByRole('button', { name: 'Accept' })[0]!)
    expect(screen.queryByText('Connect Google Calendar to add events.')).not.toBeInTheDocument()
  })

  it('does NOT show connect prompt on 403 with a non-JSON body', async () => {
    server.use(
      http.post('/api/calendar/events', () => new HttpResponse('forbidden', { status: 403 })),
    )
    render(<ScheduleSuggestion {...baseProps} />)
    await userEvent.click(screen.getAllByRole('button', { name: 'Accept' })[0]!)
    expect(screen.queryByText('Connect Google Calendar to add events.')).not.toBeInTheDocument()
  })

  it('does NOT show connect prompt on 403 with a different error marker', async () => {
    server.use(
      http.post('/api/calendar/events', () =>
        HttpResponse.json({ error: 'rate_limited' }, { status: 403 }),
      ),
    )
    render(<ScheduleSuggestion {...baseProps} />)
    await userEvent.click(screen.getAllByRole('button', { name: 'Accept' })[0]!)
    expect(screen.queryByText('Connect Google Calendar to add events.')).not.toBeInTheDocument()
  })

  it('shows all-slots-skipped message when all slots rejected', async () => {
    render(<ScheduleSuggestion {...baseProps} />)
    const skipButtons = screen.getAllByText('Skip')
    await userEvent.click(skipButtons[0]!)
    await userEvent.click(screen.getByText('Skip'))
    expect(screen.getByText(/All slots skipped/)).toBeInTheDocument()
  })

  it('passes axe accessibility check', async () => {
    const { container } = render(<ScheduleSuggestion {...baseProps} />)
    expect(await axe(container)).toHaveNoViolations()
  })

  it('passes axe accessibility check in the connect-prompt state', async () => {
    server.use(
      http.post('/api/calendar/events', () =>
        HttpResponse.json({ error: 'calendar_not_connected' }, { status: 403 }),
      ),
    )
    const { container } = render(<ScheduleSuggestion {...baseProps} />)
    await userEvent.click(screen.getAllByRole('button', { name: 'Accept' })[0]!)
    expect(await screen.findByText('Connect Google Calendar to add events.')).toBeInTheDocument()
    expect(await axe(container)).toHaveNoViolations()
  })
})

describe('scheduleSuggestionPropsSchema', () => {
  it('validates correct props', () => {
    expect(scheduleSuggestionPropsSchema.safeParse(baseProps).success).toBe(true)
  })
})
