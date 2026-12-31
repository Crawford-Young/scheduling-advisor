import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { renderToString } from 'react-dom/server'
import { UnrecognizedActionError } from 'next/dist/client/components/unrecognized-action-error'
import type { Connection } from '@/server/oauth/store'
import { STALE_BUILD_NOTICE } from '@/lib/action-error-notice'
import { SIGNED_OUT_NOTICE } from '@/lib/signed-out-notice'

const mockRevoke = vi.hoisted(() => vi.fn())
vi.mock('@/server/actions/oauth-connections', () => ({ revokeConnection: mockRevoke }))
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

import { ConnectedAppsSection } from '@/app/(app)/settings/connected-apps-section'

const ZONE = 'America/Los_Angeles'
const GRANT = '1a000000-0000-4000-8000-00000000001a'
const SECOND_GRANT = '2b000000-0000-4000-8000-00000000002b'
const EVENT = '7a000000-0000-4000-8000-00000000007a'
const DISCONNECT_ERROR = 'Could not disconnect Claude. Try again.'

const CLAUDE: Connection = {
  grantId: GRANT,
  clientName: 'Claude',
  redirectHost: 'claude.ai',
  scopes: ['cybond.read', 'cybond.checkins'],
  // 03:00 UTC on Dec 1 is still Nov 30 in Los Angeles.
  connectedAt: new Date('2026-12-01T03:00:00Z'),
  lastUsedAt: new Date('2026-12-08T23:30:00Z'),
  activity: [
    { tool: 'update_event', outcome: 'ok', targetId: EVENT, at: new Date('2026-12-08T23:30:00Z') },
    {
      tool: 'create_event',
      outcome: 'write_blocked',
      targetId: null,
      at: new Date('2026-12-08T22:05:00Z'),
    },
  ],
}

const QUIET: Connection = {
  grantId: SECOND_GRANT,
  clientName: 'Desk tool',
  redirectHost: '127.0.0.1',
  scopes: ['cybond.read'],
  connectedAt: new Date('2026-12-02T18:00:00Z'),
  lastUsedAt: null,
  activity: [],
}

const BLOCKER: Connection = {
  grantId: SECOND_GRANT,
  clientName: 'Cybond Site Blocker',
  redirectHost: 'abc.chromiumapp.org',
  scopes: ['blocker:read'],
  connectedAt: new Date('2026-12-02T18:00:00Z'),
  lastUsedAt: null,
  activity: [],
}

function renderSection(
  connections: readonly Connection[] = [CLAUDE, QUIET],
  use24h = false,
): ReturnType<typeof render> {
  return render(<ConnectedAppsSection connections={connections} timeZone={ZONE} use24h={use24h} />)
}

function rowOf(name: string): HTMLElement {
  return screen.getByRole('listitem', { name })
}

async function confirmDisconnect(name = 'Claude'): Promise<void> {
  const user = userEvent.setup()
  await user.click(within(rowOf(name)).getByRole('button', { name: `Disconnect ${name}` }))
  const dialog = await screen.findByRole('alertdialog', { name: `Disconnect ${name}?` })
  await user.click(within(dialog).getByRole('button', { name: 'Disconnect' }))
}

describe('ConnectedAppsSection', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockRevoke.mockResolvedValue({ ok: true })
  })

  it('marks Disconnect unavailable in the server HTML, where a press would be lost', () => {
    const served = document.createElement('div')
    served.innerHTML = renderToString(
      <ConnectedAppsSection connections={[CLAUDE]} timeZone={ZONE} use24h={false} />,
    )

    const disconnect = served.querySelector('button[aria-label="Disconnect Claude"]')
    expect(disconnect).toHaveAttribute('aria-disabled', 'true')
    expect(disconnect).toBeDisabled()
  })

  it('enables Disconnect once the page is running', () => {
    renderSection([CLAUDE])

    expect(screen.getByRole('button', { name: 'Disconnect Claude' })).toBeEnabled()
  })

  it('holds the Recent activity toggle until the page is running', () => {
    const connections = [CLAUDE]
    const served = document.createElement('div')
    served.innerHTML = renderToString(
      <ConnectedAppsSection connections={connections} timeZone={ZONE} use24h={false} />,
    )
    const toggle = [...served.querySelectorAll('button')].find((button) =>
      button.textContent?.startsWith('Recent activity'),
    )
    expect(toggle).toHaveAttribute('aria-disabled', 'true')

    renderSection(connections)
    expect(screen.getByRole('button', { name: /^Recent activity/ })).not.toHaveAttribute(
      'aria-disabled',
    )
  })

  it('is a settings section other pages can link to', () => {
    renderSection()
    const section = screen.getByRole('region', { name: 'Connected apps' })
    expect(section).toHaveAttribute('id', 'connected-apps')
  })

  it('says so when no apps are connected', () => {
    renderSection([])
    expect(screen.getByText('No apps are connected.')).toBeInTheDocument()
    expect(screen.getByText('No apps are connected.').previousElementSibling?.tagName).toBe('svg')
    expect(screen.queryByRole('list')).toBeNull()
  })

  it('shows each connection with its host, plain-word permissions and dates in the user zone', () => {
    renderSection()
    const row = rowOf('Claude')
    expect(row).toHaveTextContent('claude.ai')
    expect(row).toHaveTextContent('Connected Nov 30, 2026')
    expect(row).toHaveTextContent('Last used Dec 8, 2026, 3:30 PM')
    expect(within(row).getByText('See your calendar.')).toBeInTheDocument()
    expect(within(row).getByText('Log check-ins and day ratings.')).toBeInTheDocument()
    expect(within(row).queryByText('Change your calendar.')).toBeNull()
    expect(row).not.toHaveTextContent('cybond.read')
    expect(rowOf('Desk tool')).toHaveTextContent('Last used never')
  })

  it('uses a 24-hour clock when the user chose one', () => {
    renderSection([CLAUDE], true)
    expect(rowOf('Claude')).toHaveTextContent('Last used Dec 8, 2026, 15:30')
  })

  it('keeps recent activity folded until asked, then lists each write as plain text', async () => {
    renderSection()
    const row = rowOf('Claude')
    expect(within(row).queryByText('update_event')).toBeNull()
    await userEvent.click(within(row).getByRole('button', { name: 'Recent activity (2)' }))
    const items = within(within(row).getByRole('list', { name: 'Recent activity' })).getAllByRole(
      'listitem',
    )
    expect(items).toHaveLength(2)
    expect(items[0]).toHaveTextContent('Dec 8, 2026, 3:30 PM')
    expect(items[0]).toHaveTextContent('update_event')
    expect(items[0]).toHaveTextContent('Done')
    expect(items[0]).toHaveTextContent(EVENT)
    expect(items[1]).toHaveTextContent('Dec 8, 2026, 2:05 PM')
    expect(items[1]).toHaveTextContent('create_event')
    expect(items[1]).toHaveTextContent('Over the change limit')
    // The target is an id shown as text, never a link or anything the client wrote.
    expect(within(row).queryByRole('link')).toBeNull()
  })

  it('says a connection with no writes has no activity', () => {
    renderSection()
    const row = rowOf('Desk tool')
    expect(row).toHaveTextContent('No activity yet.')
    expect(within(row).queryByRole('button', { name: /Recent activity/ })).toBeNull()
  })

  it('asks before disconnecting and says how soon access ends', async () => {
    renderSection()
    const user = userEvent.setup()
    await user.click(within(rowOf('Claude')).getByRole('button', { name: 'Disconnect Claude' }))
    const dialog = await screen.findByRole('alertdialog', { name: 'Disconnect Claude?' })
    expect(dialog).toHaveTextContent('It loses access within a few seconds.')
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    expect(mockRevoke).not.toHaveBeenCalled()
  })

  it('disconnects only the confirmed grant, then refreshes the list', async () => {
    renderSection()
    await confirmDisconnect()
    await waitFor(() => expect(mockRefresh).toHaveBeenCalled())
    expect(mockRevoke).toHaveBeenCalledTimes(1)
    expect(mockRevoke).toHaveBeenCalledWith(GRANT)
    expect(mockToastError).not.toHaveBeenCalled()
  })

  it('only refreshes when the app was already disconnected elsewhere', async () => {
    mockRevoke.mockResolvedValue({ error: 'Not found' })
    renderSection()
    await confirmDisconnect()
    await waitFor(() => expect(mockRefresh).toHaveBeenCalled())
    expect(mockToastError).not.toHaveBeenCalled()
  })

  it('toasts a generic error when the action refuses, and refreshes the real list', async () => {
    mockRevoke.mockResolvedValue({ error: 'Invalid input' })
    renderSection()
    await confirmDisconnect()
    await waitFor(() => expect(mockToastError).toHaveBeenCalledWith(DISCONNECT_ERROR))
    expect(mockRefresh).toHaveBeenCalled()
  })

  it('toasts the same generic error when the action throws', async () => {
    mockRevoke.mockRejectedValue(new Error('db down'))
    renderSection()
    await confirmDisconnect()
    await waitFor(() => expect(mockToastError).toHaveBeenCalledWith(DISCONNECT_ERROR))
    expect(mockToastError).not.toHaveBeenCalledWith(expect.stringContaining('db down'))
  })

  // Nothing was revoked, and a refresh from an older build's tab hard-reloads
  // it, which would drop the notice and any unsaved Settings edits (#49).
  it.each([
    ['an older build', new UnrecognizedActionError('Server Action not found'), STALE_BUILD_NOTICE],
    ['an ended session', new Error('Unauthorized'), SIGNED_OUT_NOTICE],
  ])('shows only the notice for %s, and does not refresh', async (_, error, notice) => {
    mockRevoke.mockRejectedValue(error)
    renderSection()
    await confirmDisconnect()
    await waitFor(() => expect(mockToastError).toHaveBeenCalledWith(notice, expect.anything()))
    expect(mockToastError).toHaveBeenCalledTimes(1)
    expect(mockRefresh).not.toHaveBeenCalled()
  })

  it('shows Cybond’s own extension with what it reads, and no write activity line (#841)', async () => {
    renderSection([BLOCKER])
    const row = within(rowOf('Cybond Site Blocker'))
    expect(row.getByText('See your site blocking list.')).toBeInTheDocument()
    expect(row.queryByText('No activity yet.')).not.toBeInTheDocument()
    await userEvent
      .setup()
      .click(row.getByRole('button', { name: 'Disconnect Cybond Site Blocker' }))
    const dialog = await screen.findByRole('alertdialog')
    expect(dialog).toHaveTextContent('It can no longer read your site blocking list.')
    expect(dialog).not.toHaveTextContent(/calendar/)
  })

  it('names the phone app and what disconnecting it does, with no activity or host', async () => {
    renderSection([
      {
        ...BLOCKER,
        clientName: 'Cybond phone app',
        redirectHost: 'dev.crawfordyoung.cybond',
        scopes: ['app:use'],
      },
    ])
    const row = within(rowOf('Cybond phone app'))
    expect(row.getByText('Use your calendar, check-ins and friends.')).toBeInTheDocument()
    expect(row.getByText(/^Connected /)).toBeInTheDocument()
    expect(row.queryByText(/dev\.crawfordyoung/)).not.toBeInTheDocument()
    expect(row.queryByText('No activity yet.')).not.toBeInTheDocument()
    await userEvent.setup().click(row.getByRole('button', { name: 'Disconnect Cybond phone app' }))
    expect(await screen.findByRole('alertdialog')).toHaveTextContent(
      'It can no longer see or change your calendar, check-ins or friends, or talk with Cy, on any phone you signed in on.',
    )
  })

  it('axe clean, empty and with activity open', async () => {
    const { axe } = await import('jest-axe')
    const empty = renderSection([])
    expect(await axe(empty.container)).toHaveNoViolations()
    empty.unmount()
    const { container } = renderSection()
    await userEvent.click(
      within(rowOf('Claude')).getByRole('button', { name: 'Recent activity (2)' }),
    )
    expect(await axe(container)).toHaveNoViolations()
  })
})
