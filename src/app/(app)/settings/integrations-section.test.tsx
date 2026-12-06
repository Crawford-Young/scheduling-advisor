import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

const mockConnect = vi.hoisted(() => vi.fn())
const mockDisconnect = vi.hoisted(() => vi.fn())
vi.mock('@/server/actions/google-calendar', () => ({
  connectGoogleCalendar: mockConnect,
  disconnectGoogleCalendar: mockDisconnect,
}))
const mockRefresh = vi.hoisted(() => vi.fn())
vi.mock('@/server/actions/calendar-prefs', () => ({ setRemindersEnabled: vi.fn() }))
vi.mock('@/server/actions/push-subscriptions', () => ({
  subscribeToPush: vi.fn(),
  unsubscribeFromPush: vi.fn(),
}))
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

const PROPS = { remindersEnabled: false, vapidPublicKey: 'BAEC_v8' } as const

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
    render(<IntegrationsSection {...PROPS} status="not_connected" />)
    await userEvent.click(screen.getByRole('button', { name: 'Connect' }))
    await waitFor(() => expect(mockToastError).toHaveBeenCalledWith(CONNECT_ERROR))
    expect(mockToastError).toHaveBeenCalledTimes(1)
  })

  it('does not toast when connecting redirects to Google', async () => {
    const error = redirectError()
    mockConnect.mockRejectedValue(error)
    render(<IntegrationsSection {...PROPS} status="not_connected" />)
    await userEvent.click(screen.getByRole('button', { name: 'Connect' }))
    await waitFor(() => expect(mockConnect).toHaveBeenCalled())
    expect(mockToastError).not.toHaveBeenCalled()
  })

  it('toasts a generic error when disconnecting fails, then refreshes the real status', async () => {
    mockDisconnect.mockRejectedValue(new Error('db down'))
    render(<IntegrationsSection {...PROPS} status="connected" />)
    await userEvent.click(screen.getByRole('button', { name: 'Disconnect' }))
    await waitFor(() => expect(mockToastError).toHaveBeenCalledWith(DISCONNECT_ERROR))
    expect(mockRefresh).toHaveBeenCalled()
  })

  it('does not toast after a successful disconnect', async () => {
    mockDisconnect.mockResolvedValue(undefined)
    render(<IntegrationsSection {...PROPS} status="connected" />)
    await userEvent.click(screen.getByRole('button', { name: 'Disconnect' }))
    await waitFor(() => expect(mockRefresh).toHaveBeenCalled())
    expect(mockToastError).not.toHaveBeenCalled()
  })

  it('not_connected: shows status + Connect button, fires connect action with /settings', async () => {
    render(<IntegrationsSection {...PROPS} status="not_connected" />)
    expect(screen.getByText('Not connected')).toBeInTheDocument()
    expect(
      screen.getByText('Cy uses your Google Calendar to add events you accept.'),
    ).toBeInTheDocument()
    expect(document.body.textContent).not.toMatch(/availability/i)
    await userEvent.click(screen.getByRole('button', { name: 'Connect' }))
    expect(mockConnect).toHaveBeenCalledWith('/settings')
  })

  it('connected: shows status + Disconnect button, fires disconnect then refresh', async () => {
    mockDisconnect.mockResolvedValue(undefined)
    render(<IntegrationsSection {...PROPS} status="connected" />)
    expect(screen.getByText('Connected')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Disconnect' }))
    expect(mockDisconnect).toHaveBeenCalled()
    expect(mockRefresh).toHaveBeenCalled()
  })

  it('lets the connect row wrap on narrow screens', () => {
    render(<IntegrationsSection {...PROPS} status="not_connected" />)

    const row = screen.getByRole('button', { name: 'Connect' }).parentElement as HTMLElement
    expect(row).toHaveClass('flex-wrap')
  })

  it('axe clean', async () => {
    const { container } = render(<IntegrationsSection {...PROPS} status="connected" />)
    const { axe } = await import('jest-axe')
    expect(await axe(container)).toHaveNoViolations()
  })

  describe('Install Cybond row', () => {
    const IPHONE =
      'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1'

    beforeEach(() => {
      Object.defineProperty(navigator, 'userAgent', { value: IPHONE, configurable: true })
    })
    afterEach(() => {
      Reflect.deleteProperty(navigator, 'userAgent')
    })

    it('is a plain row in this card, after Google Calendar, not a card of its own', () => {
      const { container } = render(<IntegrationsSection {...PROPS} status="not_connected" />)
      const install = screen.getByText('Install Cybond')
      expect(screen.getByText('Tap Share, then Add to Home Screen.')).toBeInTheDocument()
      expect(container.querySelectorAll('h2')).toHaveLength(1)
      const google = screen.getByText('Google Calendar')
      expect(
        google.compareDocumentPosition(install) & Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy()
    })

    it('is followed by the Reminders switch row, in this same card', () => {
      const { container } = render(
        <IntegrationsSection {...PROPS} remindersEnabled status="not_connected" />,
      )
      const reminders = screen.getByRole('switch', { name: 'Reminders' })
      expect(reminders).toHaveAttribute('aria-checked', 'true')
      expect(container.querySelectorAll('h2')).toHaveLength(1)
      expect(
        screen.getByText('Install Cybond').compareDocumentPosition(reminders) &
          Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy()
    })

    it('axe clean with the row showing', async () => {
      const { container } = render(<IntegrationsSection {...PROPS} status="connected" />)
      const { axe } = await import('jest-axe')
      expect(await axe(container)).toHaveNoViolations()
    })
  })
})
