import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, waitFor, within } from '@testing-library/react'
import { renderToString } from 'react-dom/server'
import userEvent from '@testing-library/user-event'
import { UnrecognizedActionError } from 'next/dist/client/components/unrecognized-action-error'
import { STALE_BUILD_NOTICE } from '@/lib/action-error-notice'
import { SIGNED_OUT_NOTICE } from '@/lib/signed-out-notice'

const mockConnect = vi.hoisted(() => vi.fn())
const mockDisconnect = vi.hoisted(() => vi.fn())
vi.mock('@/server/actions/google-calendar', () => ({
  connectGoogleCalendar: mockConnect,
  disconnectGoogleCalendar: mockDisconnect,
}))
const mockReplace = vi.hoisted(() => vi.fn())
const mockRefresh = vi.hoisted(() => vi.fn())
vi.mock('@/server/actions/calendar-prefs', () => ({ setRemindersEnabled: vi.fn() }))
vi.mock('@/server/actions/push-subscriptions', () => ({
  subscribeToPush: vi.fn(),
  unsubscribeFromPush: vi.fn(),
}))
vi.mock('next/navigation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/navigation')>()),
  useRouter: () => ({ refresh: mockRefresh, replace: mockReplace }),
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
const LEFT_AT_GOOGLE =
  "Cybond no longer has your calendar. To remove it at Google too, open your Google Account's third-party access."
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

  // Nothing was disconnected, and a refresh from an older build's tab
  // hard-reloads it, which would drop the notice and any unsaved Settings edits (#49).
  it.each([
    ['an older build', new UnrecognizedActionError('Server Action not found'), STALE_BUILD_NOTICE],
    ['an ended session', new Error('Unauthorized'), SIGNED_OUT_NOTICE],
  ])(
    'shows only the notice when %s disconnects, and does not refresh',
    async (_, error, notice) => {
      mockDisconnect.mockRejectedValue(error)
      render(<IntegrationsSection {...PROPS} status="connected" />)
      await userEvent.click(screen.getByRole('button', { name: 'Disconnect' }))
      await waitFor(() => expect(mockToastError).toHaveBeenCalledWith(notice, expect.anything()))
      expect(mockToastError).toHaveBeenCalledTimes(1)
      // Put away: while it shows, the signed-out notice follows every dialog that opens.
      mockToastError.mock.lastCall?.[1].onDismiss?.()
      expect(mockRefresh).not.toHaveBeenCalled()
    },
  )

  it('does not toast after a successful disconnect', async () => {
    mockDisconnect.mockResolvedValue({ leftAtGoogle: false, unfinished: null })
    render(<IntegrationsSection {...PROPS} status="connected" />)
    await userEvent.click(screen.getByRole('button', { name: 'Disconnect' }))
    await waitFor(() => expect(mockRefresh).toHaveBeenCalled())
    expect(mockToastError).not.toHaveBeenCalled()
  })

  it('not_connected: shows status + Connect button, fires connect action back to its own section', async () => {
    render(<IntegrationsSection {...PROPS} status="not_connected" />)
    expect(
      screen.getByText('Not connected. Cy uses your Google Calendar to add events you accept.'),
    ).toBeInTheDocument()
    expect(document.body.textContent).not.toMatch(/availability/i)
    await userEvent.click(screen.getByRole('button', { name: 'Connect' }))
    expect(mockConnect).toHaveBeenCalledWith('/settings#integrations')
  })

  it('connected: shows status + Disconnect button, fires disconnect then refresh', async () => {
    mockDisconnect.mockResolvedValue({ leftAtGoogle: false, unfinished: null })
    render(<IntegrationsSection {...PROPS} status="connected" />)
    expect(screen.getByText(/^Connected\. Cy uses/)).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Disconnect' }))
    expect(mockDisconnect).toHaveBeenCalled()
    expect(mockRefresh).toHaveBeenCalled()
  })

  it('says what is left to do when Google still has the grant, and nothing otherwise', async () => {
    mockDisconnect.mockResolvedValueOnce({ leftAtGoogle: false, unfinished: null })
    const { container, rerender } = render(<IntegrationsSection {...PROPS} status="connected" />)
    await userEvent.click(screen.getByRole('button', { name: 'Disconnect' }))
    await waitFor(() => expect(mockRefresh).toHaveBeenCalled())
    expect(screen.queryByText(LEFT_AT_GOOGLE)).not.toBeInTheDocument()

    mockDisconnect.mockResolvedValueOnce({ leftAtGoogle: true, unfinished: null })
    await userEvent.click(screen.getByRole('button', { name: 'Disconnect' }))
    expect(await screen.findByText(LEFT_AT_GOOGLE)).toHaveAttribute('role', 'status')
    // It outlives the refresh that shows the calendar as disconnected.
    rerender(<IntegrationsSection {...PROPS} status="not_connected" />)
    expect(screen.getByText(LEFT_AT_GOOGLE)).toBeInTheDocument()
    expect(mockToastError).not.toHaveBeenCalled()
    const { axe } = await import('jest-axe')
    expect(await axe(container)).toHaveNoViolations()
  })

  it('says both when the import could not be stopped either, and keeps the line on a second try', async () => {
    mockDisconnect.mockResolvedValueOnce({ leftAtGoogle: true, unfinished: 'import' })
    const { rerender } = render(<IntegrationsSection {...PROPS} status="connected" />)
    await userEvent.click(screen.getByRole('button', { name: 'Disconnect' }))
    expect(await screen.findByText(LEFT_AT_GOOGLE)).toBeInTheDocument()
    expect(mockToastError).toHaveBeenCalledExactlyOnceWith(
      'Google Calendar is disconnected, but its import could not be stopped. Try again.',
    )
    expect(mockRefresh).toHaveBeenCalledOnce()

    mockDisconnect.mockResolvedValueOnce({ leftAtGoogle: false, unfinished: null })
    rerender(<IntegrationsSection {...PROPS} status="not_connected" importWithoutConnection />)
    await userEvent.click(screen.getByRole('button', { name: 'Stop the import' }))
    await userEvent.click(screen.getByRole('button', { name: 'Stop the import' }))
    await waitFor(() => expect(mockRefresh).toHaveBeenCalledTimes(2))
    expect(screen.getByText(LEFT_AT_GOOGLE)).toBeInTheDocument()
    expect(mockToastError).toHaveBeenCalledOnce()
  })

  it('says the import stopped when only the rest of the disconnect failed', async () => {
    mockDisconnect.mockResolvedValue({ leftAtGoogle: false, unfinished: 'disconnect' })
    render(<IntegrationsSection {...PROPS} status="connected" />)
    await userEvent.click(screen.getByRole('button', { name: 'Disconnect' }))
    await waitFor(() =>
      expect(mockToastError).toHaveBeenCalledExactlyOnceWith(
        'Nothing more is imported from Google Calendar, but the disconnect was not finished. Try again.',
      ),
    )
    expect(mockRefresh).toHaveBeenCalledOnce()
  })

  it('drops a refused connect’s words from the address once they disconnect', async () => {
    mockDisconnect.mockResolvedValue({ leftAtGoogle: false, unfinished: null })
    const { unmount } = render(<IntegrationsSection {...PROPS} status="connected" />)
    await userEvent.click(screen.getByRole('button', { name: 'Disconnect' }))
    expect(mockReplace).not.toHaveBeenCalled()
    unmount()
    render(<IntegrationsSection {...PROPS} status="connected" notice="Disconnect first." />)
    await userEvent.click(screen.getByRole('button', { name: 'Disconnect' }))
    expect(mockReplace).toHaveBeenCalledWith('/settings#integrations', { scroll: false })
  })

  it('keeps a refused connect’s words when the disconnect fails', async () => {
    mockDisconnect.mockRejectedValue(new Error('db down'))
    render(<IntegrationsSection {...PROPS} status="connected" notice="Disconnect first." />)
    await userEvent.click(screen.getByRole('button', { name: 'Disconnect' }))
    await waitFor(() => expect(mockRefresh).toHaveBeenCalled())
    expect(mockReplace).not.toHaveBeenCalled()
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
      mockDisconnect.mockResolvedValue({ leftAtGoogle: false, unfinished: null })
      await openDisconnect()
      expect(mockDisconnect).not.toHaveBeenCalled()
      const choice = within(dialog()).getByRole('radiogroup', { name: 'Imported events' })
      expect(within(choice).getByRole('radio', { name: 'Keep them in Cybond' })).toBeChecked()
      await userEvent.click(within(dialog()).getByRole('button', { name: 'Disconnect' }))
      await waitFor(() => expect(mockRefresh).toHaveBeenCalled())
      expect(mockDisconnect).toHaveBeenCalledWith({ imported: 'keep' })
    })

    it('removes the upcoming imported events when chosen, keeping fixed and past ones', async () => {
      mockDisconnect.mockResolvedValue({ leftAtGoogle: false, unfinished: null })
      await openDisconnect()
      const remove = within(dialog()).getByRole('radio', { name: 'Remove upcoming ones' })
      expect(remove).toHaveAccessibleDescription(
        'Events you marked fixed, or that already happened, stay. Series you merged in Cybond stay too.',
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

  // cybond-specs#63: the grant is gone, refused or dropped by a disconnect that did
  // not finish, and the person is told until they act.
  describe('A connection that needs a reconnect', () => {
    it('says so, and offers Reconnect before Disconnect', async () => {
      mockConnect.mockResolvedValue(undefined)
      mockDisconnect.mockResolvedValue({ leftAtGoogle: false, unfinished: null })
      render(<IntegrationsSection {...PROPS} status="reconnect_needed" />)
      expect(
        screen.getByText(
          'Cybond no longer has access to Google Calendar. Reconnect it so Cy can add the events you accept.',
        ),
      ).toBeInTheDocument()
      const [reconnect, disconnect] = screen.getAllByRole('button')
      expect(reconnect).toHaveTextContent('Reconnect')
      expect(disconnect).toHaveTextContent('Disconnect')
      await userEvent.click(reconnect!)
      expect(mockConnect).toHaveBeenCalledExactlyOnceWith('/settings#integrations')
      await userEvent.click(disconnect!)
      await waitFor(() => expect(mockDisconnect).toHaveBeenCalledExactlyOnceWith())
    })

    it('asks what to do with imported events when calendars are still selected', async () => {
      render(<IntegrationsSection {...PROPS} status="reconnect_needed" importWithoutConnection />)
      expect(
        screen.getByText(
          'Cybond no longer has access to Google Calendar. Reconnect it to keep importing, or disconnect.',
        ),
      ).toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Reconnect' })).toBeInTheDocument()
      await userEvent.click(screen.getByRole('button', { name: 'Disconnect' }))
      expect(
        screen.getByRole('alertdialog', { name: 'Disconnect Google Calendar?' }),
      ).toBeInTheDocument()
    })

    it('has no axe violations, with a connect’s notice above it', async () => {
      const { container } = render(
        <IntegrationsSection {...PROPS} status="reconnect_needed" notice="It was not connected." />,
      )
      expect(screen.getByRole('alert')).toHaveTextContent('It was not connected.')
      const { axe } = await import('jest-axe')
      expect(await axe(container)).toHaveNoViolations()
    })
  })

  // #407: Google Calendar reads as not connected while calendars are still
  // selected, with no account on record: an older build let go of it first.
  // Reconnect comes first, then stopping the import with its keep-or-remove question.
  describe('Not connected with calendars still selected', () => {
    const STOP = 'Stop the import'
    const STOP_DIALOG = 'Stop the Google Calendar import?'

    function renderSelectedWithoutConnection(): void {
      render(<IntegrationsSection {...PROPS} status="not_connected" importWithoutConnection />)
    }

    it('says Google Calendar is no longer connected, offering Reconnect before stopping the import', () => {
      renderSelectedWithoutConnection()
      expect(
        screen.getByText(
          'Google Calendar is no longer connected. Reconnect to keep importing, or stop the import.',
        ),
      ).toBeInTheDocument()
      expect(screen.queryByText(/disconnect/i)).not.toBeInTheDocument()
      const buttons = screen.getAllByRole('button').map((button) => button.textContent)
      expect(buttons.indexOf('Reconnect')).toBeGreaterThanOrEqual(0)
      expect(buttons.indexOf('Reconnect')).toBeLessThan(buttons.indexOf(STOP))
      expect(screen.queryByRole('button', { name: 'Connect' })).not.toBeInTheDocument()
    })

    it('reconnects through the calendar connect flow', async () => {
      mockConnect.mockResolvedValue(undefined)
      renderSelectedWithoutConnection()
      await userEvent.click(screen.getByRole('button', { name: 'Reconnect' }))
      expect(mockConnect).toHaveBeenCalledExactlyOnceWith('/settings#integrations')
    })

    it('stops the import with the chosen answer, then refreshes', async () => {
      mockDisconnect.mockResolvedValue({ leftAtGoogle: false, unfinished: null })
      renderSelectedWithoutConnection()
      await userEvent.click(screen.getByRole('button', { name: STOP }))
      const dialog = screen.getByRole('alertdialog', { name: STOP_DIALOG })
      expect(
        within(dialog).getByText('Nothing more is imported from Google Calendar.'),
      ).toBeInTheDocument()
      await userEvent.click(within(dialog).getByRole('radio', { name: 'Remove upcoming ones' }))
      await userEvent.click(within(dialog).getByRole('button', { name: STOP }))
      await waitFor(() => expect(mockRefresh).toHaveBeenCalled())
      expect(mockDisconnect).toHaveBeenCalledExactlyOnceWith({ imported: 'remove' })
    })

    it('shows the plain status when no calendar is left selected', () => {
      render(<IntegrationsSection {...PROPS} status="not_connected" />)
      expect(screen.queryByRole('button', { name: STOP })).not.toBeInTheDocument()
      expect(screen.queryByRole('button', { name: 'Reconnect' })).not.toBeInTheDocument()
    })

    it('axe clean, in dark and light themes, with the stop dialog closed and open', async () => {
      renderSelectedWithoutConnection()
      const { axe } = await import('jest-axe')
      for (const theme of ['dark', 'light']) {
        document.documentElement.className = theme
        expect(await axe(document.body)).toHaveNoViolations()
      }
      await userEvent.click(screen.getByRole('button', { name: STOP }))
      expect(screen.getByRole('alertdialog', { name: STOP_DIALOG })).toBeInTheDocument()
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

/** The buttons as the server sends them, before any script has run. */
function served(element: React.JSX.Element): HTMLButtonElement[] {
  const container = document.createElement('div')
  container.innerHTML = renderToString(element)
  return [...container.querySelectorAll('button')]
}

/** The name of a button: its label, else its words. */
const nameOf = (button: HTMLElement): string =>
  button.getAttribute('aria-label') ?? button.textContent ?? ''

describe('IntegrationsSection before the page is running', () => {
  it.each([
    ['not connected', { status: 'not_connected' }, ['Connect']],
    ['connected', { status: 'connected' }, ['Disconnect']],
    ['connected, importing', { status: 'connected', hasImportedCalendars: true }, ['Disconnect']],
    ['needing a reconnect', { status: 'reconnect_needed' }, ['Reconnect', 'Disconnect']],
    [
      'importing without a connection',
      { status: 'not_connected', importWithoutConnection: true },
      ['Reconnect', 'Stop the import'],
    ],
  ] as const)('holds its buttons when %s', (_state, props, names) => {
    const buttons = served(<IntegrationsSection {...PROPS} {...props} />)

    for (const name of names) {
      const button = buttons.find((each) => nameOf(each) === name)
      expect(button).toHaveAttribute('aria-disabled', 'true')
    }
  })

  it.each([
    ['Connect', { status: 'not_connected' }],
    ['Reconnect', { status: 'reconnect_needed' }],
    ['Reconnect', { status: 'not_connected', importWithoutConnection: true }],
  ] as const)('makes %s look unavailable too, and no other button', (name, props) => {
    const buttons = served(<IntegrationsSection {...PROPS} {...props} />)

    expect(buttons.filter((each) => each.disabled).map(nameOf)).toEqual([name])
  })

  it('leaves a connected calendar looking as it will once running', () => {
    const buttons = served(<IntegrationsSection {...PROPS} status="connected" />)

    expect(buttons.map(nameOf)).toContain('Disconnect')
    expect(buttons.filter((each) => each.disabled)).toEqual([])
  })

  it.each(['not_connected', 'connected', 'reconnect_needed'] as const)(
    'releases them once running (%s)',
    (status) => {
      render(<IntegrationsSection {...PROPS} status={status} />)

      for (const button of screen.getAllByRole('button')) {
        expect(button).not.toHaveAttribute('aria-disabled')
        expect(button).toBeEnabled()
      }
    },
  )
})
