import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, waitFor, within } from '@testing-library/react'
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
    expect(
      screen.getByText('Not connected. Cy uses your Google Calendar to add events you accept.'),
    ).toBeInTheDocument()
    expect(document.body.textContent).not.toMatch(/availability/i)
    await userEvent.click(screen.getByRole('button', { name: 'Connect' }))
    expect(mockConnect).toHaveBeenCalledWith('/settings')
  })

  it('connected: shows status + Disconnect button, fires disconnect then refresh', async () => {
    mockDisconnect.mockResolvedValue(undefined)
    render(<IntegrationsSection {...PROPS} status="connected" />)
    expect(screen.getByText(/^Connected\. Cy uses/)).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Disconnect' }))
    expect(mockDisconnect).toHaveBeenCalled()
    expect(mockRefresh).toHaveBeenCalled()
  })

  it('is a flat section titled Integrations, anchored at #integrations', () => {
    render(<IntegrationsSection {...PROPS} status="not_connected" />)
    const section = document.getElementById('integrations')
    expect(screen.getByRole('region', { name: 'Integrations' })).toBe(section)
    expect(section?.querySelector('.bg-card')).toBeNull()
  })

  // One row per integration in a hairline-divided list, so another row
  // (e.g. installing the app) drops in after Google Calendar.
  it('puts Google Calendar on one row of a divided list, its button trailing', () => {
    render(<IntegrationsSection {...PROPS} status="not_connected" />)
    const button = screen.getByRole('button', { name: 'Connect' })
    const row = button.parentElement as HTMLElement
    expect(row).toHaveClass('min-h-12')
    expect(row).toHaveTextContent('Google Calendar')
    expect(row.parentElement).toHaveClass('divide-y')
  })

  // cybond-specs#44: with imported calendars, Disconnect asks what happens to their events.
  describe('Disconnect with imported calendars', () => {
    function openDisconnect(): Promise<void> {
      render(<IntegrationsSection {...PROPS} status="connected" hasImportedCalendars />)
      return userEvent.click(screen.getByRole('button', { name: 'Disconnect' }))
    }

    function dialog(): HTMLElement {
      return screen.getByRole('alertdialog', { name: 'Disconnect Google Calendar?' })
    }

    it('asks first and keeps the imported events by default', async () => {
      mockDisconnect.mockResolvedValue(undefined)
      await openDisconnect()
      expect(mockDisconnect).not.toHaveBeenCalled()
      const choice = within(dialog()).getByRole('radiogroup', { name: 'Imported events' })
      expect(within(choice).getByRole('radio', { name: 'Keep them in Cybond' })).toBeChecked()
      await userEvent.click(within(dialog()).getByRole('button', { name: 'Disconnect' }))
      await waitFor(() => expect(mockRefresh).toHaveBeenCalled())
      expect(mockDisconnect).toHaveBeenCalledWith({ imported: 'keep' })
    })

    it('removes the upcoming imported events when chosen, keeping fixed and past ones', async () => {
      mockDisconnect.mockResolvedValue(undefined)
      await openDisconnect()
      const remove = within(dialog()).getByRole('radio', { name: 'Remove upcoming ones' })
      expect(remove).toHaveAccessibleDescription(
        'Events you marked fixed, or that already happened, stay.',
      )
      await userEvent.click(remove)
      await userEvent.click(within(dialog()).getByRole('button', { name: 'Disconnect' }))
      await waitFor(() => expect(mockDisconnect).toHaveBeenCalledWith({ imported: 'remove' }))
    })

    it('does nothing on Cancel', async () => {
      await openDisconnect()
      await userEvent.click(within(dialog()).getByRole('button', { name: 'Cancel' }))
      expect(mockDisconnect).not.toHaveBeenCalled()
    })

    it('toasts a generic error when the disconnect fails, then refreshes', async () => {
      mockDisconnect.mockRejectedValue(new Error('db down'))
      await openDisconnect()
      await userEvent.click(within(dialog()).getByRole('button', { name: 'Disconnect' }))
      await waitFor(() => expect(mockToastError).toHaveBeenCalledWith(DISCONNECT_ERROR))
      expect(mockRefresh).toHaveBeenCalled()
    })

    it('has no axe violations with the dialog open, in dark and light themes', async () => {
      await openDisconnect()
      const { axe } = await import('jest-axe')
      for (const theme of ['dark', 'light']) {
        document.documentElement.className = theme
        // Radix's focus-guard sentinels are aria-hidden + tabindex=0 by design.
        expect(
          await axe(document.body, { rules: { 'aria-hidden-focus': { enabled: false } } }),
        ).toHaveNoViolations()
      }
      document.documentElement.className = ''
    })
  })

  // #407: the tokens are cleared before the import stops, so a failed import
  // step leaves the person not connected with calendars still selected. The
  // disconnect stays reachable, with its keep-or-remove question.
  describe('An unfinished disconnect', () => {
    function renderUnfinished(): void {
      render(<IntegrationsSection {...PROPS} status="not_connected" unfinishedDisconnect />)
    }

    it('says the disconnect did not finish, beside Connect', () => {
      renderUnfinished()
      expect(
        screen.getByText(
          "Not connected, but the last disconnect didn't finish: finish it to stop the import.",
        ),
      ).toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Connect' })).toBeInTheDocument()
    })

    it('retries the disconnect with the chosen answer, then refreshes', async () => {
      mockDisconnect.mockResolvedValue(undefined)
      renderUnfinished()
      await userEvent.click(screen.getByRole('button', { name: 'Finish disconnecting' }))
      const dialog = screen.getByRole('alertdialog', { name: 'Disconnect Google Calendar?' })
      await userEvent.click(within(dialog).getByRole('radio', { name: 'Remove upcoming ones' }))
      await userEvent.click(within(dialog).getByRole('button', { name: 'Disconnect' }))
      await waitFor(() => expect(mockRefresh).toHaveBeenCalled())
      expect(mockDisconnect).toHaveBeenCalledExactlyOnceWith({ imported: 'remove' })
    })

    it('shows the plain status when nothing is left to finish', () => {
      render(<IntegrationsSection {...PROPS} status="not_connected" />)
      expect(screen.queryByRole('button', { name: 'Finish disconnecting' })).not.toBeInTheDocument()
    })

    it('axe clean, in dark and light themes', async () => {
      renderUnfinished()
      const { axe } = await import('jest-axe')
      for (const theme of ['dark', 'light']) {
        document.documentElement.className = theme
        expect(await axe(document.body)).toHaveNoViolations()
      }
      document.documentElement.className = ''
    })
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

    it('is the next row of the same divided list, after Google Calendar, with no heading of its own', () => {
      const { container } = render(<IntegrationsSection {...PROPS} status="not_connected" />)
      expect(screen.getByText('Tap Share, then Add to Home Screen.')).toBeInTheDocument()
      expect(container.querySelectorAll('h2')).toHaveLength(1)
      const googleRow = screen.getByRole('button', { name: 'Connect' }).parentElement as HTMLElement
      const list = googleRow.parentElement as HTMLElement
      expect(list).toHaveClass('divide-y')
      const installRow = list.children[1] as HTMLElement
      expect(installRow).toHaveClass('min-h-12')
      expect(installRow).toHaveTextContent('Install Cybond')
    })

    it('is followed by the Reminders switch as the third row of the same list', () => {
      const { container } = render(
        <IntegrationsSection {...PROPS} remindersEnabled status="not_connected" />,
      )
      const reminders = screen.getByRole('switch', { name: 'Reminders' })
      expect(reminders).toHaveAttribute('aria-checked', 'true')
      expect(container.querySelectorAll('h2')).toHaveLength(1)
      const googleRow = screen.getByRole('button', { name: 'Connect' }).parentElement as HTMLElement
      const list = googleRow.parentElement as HTMLElement
      expect(Array.from(list.children)).toHaveLength(3)
      const [google, install, remindersRow] = Array.from(list.children) as [
        HTMLElement,
        HTMLElement,
        HTMLElement,
      ]
      expect(install).toHaveTextContent('Install Cybond')
      // The list item wraps a Row plus the row's live region, kept outside the Row.
      expect(reminders.parentElement).toHaveClass('min-h-12')
      expect(remindersRow).toContainElement(reminders)
      expect(
        google.compareDocumentPosition(install) & Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy()
      expect(
        install.compareDocumentPosition(remindersRow) & Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy()
    })

    it('axe clean with the row showing', async () => {
      const { container } = render(<IntegrationsSection {...PROPS} status="connected" />)
      const { axe } = await import('jest-axe')
      expect(await axe(container)).toHaveNoViolations()
    })
  })
})
