import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

const mockConnect = vi.hoisted(() => vi.fn())
const mockDisconnect = vi.hoisted(() => vi.fn())
vi.mock('@/server/actions/google-calendar', () => ({
  connectGoogleCalendar: mockConnect,
  disconnectGoogleCalendar: mockDisconnect,
}))
const mockRefresh = vi.hoisted(() => vi.fn())
vi.mock('next/navigation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/navigation')>()),
  useRouter: () => ({ refresh: mockRefresh }),
}))
const mockToastError = vi.hoisted(() => vi.fn())
vi.mock('@/lib/ui', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/ui')>()),
  toast: { error: mockToastError },
}))

import { redirect } from 'next/navigation'
import { IntegrationsSection } from '@/app/(app)/settings/integrations-section'

const CONNECT_ERROR = 'Could not connect Google Calendar. Try again.'
const DISCONNECT_ERROR = 'Could not disconnect Google Calendar. Try again.'

/** The error a server action's redirect (here, to Google's consent page) rejects with. */
function redirectError(): unknown {
  try {
    redirect('https://accounts.google.com/o/oauth2/v2/auth')
  } catch (err) {
    return err
  }
}

describe('IntegrationsSection', () => {
  beforeEach(() => vi.clearAllMocks())

  it('toasts a generic error when connecting fails', async () => {
    mockConnect.mockRejectedValue(new Error('Too many requests'))
    render(<IntegrationsSection status="not_connected" />)
    await userEvent.click(screen.getByRole('button', { name: 'Connect' }))
    await waitFor(() => expect(mockToastError).toHaveBeenCalledWith(CONNECT_ERROR))
    expect(mockToastError).toHaveBeenCalledTimes(1)
  })

  it('does not toast when connecting redirects to Google', async () => {
    const error = redirectError()
    mockConnect.mockRejectedValue(error)
    render(<IntegrationsSection status="not_connected" />)
    await userEvent.click(screen.getByRole('button', { name: 'Connect' }))
    await waitFor(() => expect(mockConnect).toHaveBeenCalled())
    expect(mockToastError).not.toHaveBeenCalled()
  })

  it('toasts a generic error when disconnecting fails, then refreshes the real status', async () => {
    mockDisconnect.mockRejectedValue(new Error('db down'))
    render(<IntegrationsSection status="connected" />)
    await userEvent.click(screen.getByRole('button', { name: 'Disconnect' }))
    await waitFor(() => expect(mockToastError).toHaveBeenCalledWith(DISCONNECT_ERROR))
    expect(mockRefresh).toHaveBeenCalled()
  })

  it('does not toast after a successful disconnect', async () => {
    mockDisconnect.mockResolvedValue(undefined)
    render(<IntegrationsSection status="connected" />)
    await userEvent.click(screen.getByRole('button', { name: 'Disconnect' }))
    await waitFor(() => expect(mockRefresh).toHaveBeenCalled())
    expect(mockToastError).not.toHaveBeenCalled()
  })

  it('not_connected: shows status + Connect button, fires connect action with /settings', async () => {
    render(<IntegrationsSection status="not_connected" />)
    expect(
      screen.getByText('Not connected. Cy uses your Google Calendar to add events you accept.'),
    ).toBeInTheDocument()
    expect(document.body.textContent).not.toMatch(/availability/i)
    await userEvent.click(screen.getByRole('button', { name: 'Connect' }))
    expect(mockConnect).toHaveBeenCalledWith('/settings')
  })

  it('connected: shows status + Disconnect button, fires disconnect then refresh', async () => {
    mockDisconnect.mockResolvedValue(undefined)
    render(<IntegrationsSection status="connected" />)
    expect(screen.getByText(/^Connected\. Cy uses/)).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Disconnect' }))
    expect(mockDisconnect).toHaveBeenCalled()
    expect(mockRefresh).toHaveBeenCalled()
  })

  it('is a flat section titled Integrations, anchored at #integrations', () => {
    render(<IntegrationsSection status="not_connected" />)
    const section = document.getElementById('integrations')
    expect(screen.getByRole('region', { name: 'Integrations' })).toBe(section)
    expect(section?.querySelector('.bg-card')).toBeNull()
  })

  // One row per integration in a hairline-divided list, so another row
  // (e.g. installing the app) drops in after Google Calendar.
  it('puts Google Calendar on one row of a divided list, its button trailing', () => {
    render(<IntegrationsSection status="not_connected" />)
    const button = screen.getByRole('button', { name: 'Connect' })
    const row = button.parentElement as HTMLElement
    expect(row).toHaveClass('min-h-12')
    expect(row).toHaveTextContent('Google Calendar')
    expect(row.parentElement).toHaveClass('divide-y')
  })

  it('axe clean', async () => {
    const { container } = render(<IntegrationsSection status="connected" />)
    const { axe } = await import('jest-axe')
    expect(await axe(container)).toHaveNoViolations()
  })
})
