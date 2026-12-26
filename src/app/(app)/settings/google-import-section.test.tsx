import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { axe } from 'jest-axe'
import { UnrecognizedActionError } from 'next/dist/client/components/unrecognized-action-error'
import { STALE_BUILD_NOTICE } from '@/lib/action-error-notice'
import { SYNC_LEASE_EXPIRED_ERROR, type ImportCalendarView } from '@/lib/google-import'
import { SIGNED_OUT_NOTICE } from '@/lib/signed-out-notice'

const mockConnectImport = vi.hoisted(() => vi.fn())
vi.mock('@/server/actions/google-calendar', () => ({
  connectGoogleCalendarImport: mockConnectImport,
}))
const mockRefreshList = vi.hoisted(() => vi.fn())
const mockRefreshOutlook = vi.hoisted(() => vi.fn())
const mockSelect = vi.hoisted(() => vi.fn())
const mockSyncNow = vi.hoisted(() => vi.fn())
const mockRestore = vi.hoisted(() => vi.fn())
vi.mock('@/server/actions/google-import', () => ({
  refreshGoogleImportCalendars: mockRefreshList,
  refreshOutlookImportCalendars: mockRefreshOutlook,
  setGoogleImportCalendarSelected: mockSelect,
  syncGoogleImportNow: mockSyncNow,
  restoreGoogleImport: mockRestore,
}))
const mockRouterRefresh = vi.hoisted(() => vi.fn())
vi.mock('next/navigation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/navigation')>()),
  useRouter: () => ({ refresh: mockRouterRefresh }),
}))
const mockToastError = vi.hoisted(() => vi.fn())
vi.mock('@/lib/ui', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/ui')>()),
  toast: { error: mockToastError },
}))

import { redirect } from 'next/navigation'
import { GoogleImportSection } from '@/app/(app)/settings/google-import-section'

const PRIMARY: ImportCalendarView = {
  calendarId: 'ada@example.test',
  summary: 'Ada Lovelace',
  accessRole: 'owner',
  isPrimary: true,
  selected: true,
  lastSyncedAt: new Date('2026-12-10T15:00:00Z'),
  lastError: null,
  lastSummary: { created: 3, updated: 1, removed: 0, fallbackEvents: 0, fallbackMasters: 0 },
}
const TEAM: ImportCalendarView = {
  calendarId: 'team@group.calendar.google.com',
  summary: 'Team',
  accessRole: 'writer',
  isPrimary: false,
  selected: false,
  lastSyncedAt: null,
  lastError: null,
  lastSummary: null,
}
const BROKEN: ImportCalendarView = {
  ...TEAM,
  calendarId: 'broken@group.calendar.google.com',
  summary: 'Broken',
  selected: true,
  lastSyncedAt: new Date('2026-12-09T08:00:00Z'),
  lastError: 'list:GaxiosError',
}
const BUSY: ImportCalendarView = {
  ...TEAM,
  calendarId: 'busy@group.calendar.google.com',
  summary: 'Busy times',
  accessRole: 'freeBusyReader',
}
const HOLIDAYS: ImportCalendarView = {
  ...TEAM,
  calendarId: 'holidays@group.v.calendar.google.com',
  summary: 'Holidays',
  accessRole: 'reader',
}
const SHARED_SYNCED: ImportCalendarView = {
  ...HOLIDAYS,
  calendarId: 'shared@group.calendar.google.com',
  summary: 'Shared',
  selected: true,
  lastSyncedAt: new Date('2026-12-09T08:00:00Z'),
}
const ROWS = [PRIMARY, TEAM, BROKEN, BUSY] as const

const CLOCK = { timeZone: 'UTC', use24h: false } as const
const GENERIC_ERROR = 'Something went wrong. Try again.'

function renderSection(
  calendars: readonly ImportCalendarView[] = ROWS,
  importAllowed = true,
): ReturnType<typeof render> {
  return render(
    <GoogleImportSection importAllowed={importAllowed} calendars={calendars} {...CLOCK} />,
  )
}

function statusLine(): HTMLElement {
  return screen.getByRole('status')
}

/** The error a server action's redirect (here, to Google's consent page) rejects with. */
function redirectError(): unknown {
  try {
    redirect('https://accounts.google.com/o/oauth2/v2/auth')
  } catch (err) {
    return err
  }
}

describe('GoogleImportSection', () => {
  beforeEach(() => vi.clearAllMocks())
  afterEach(() => {
    document.documentElement.className = ''
  })

  it('is a section anchored at #google-import', () => {
    renderSection()
    const section = screen.getByRole('region', { name: 'Import from Google Calendar' })
    expect(section).toHaveAttribute('id', 'google-import')
  })

  describe('before the import scopes are granted', () => {
    it('asks to allow import and sends the person back to this section', async () => {
      mockConnectImport.mockRejectedValue(redirectError())
      renderSection([], false)
      expect(screen.queryByRole('checkbox')).not.toBeInTheDocument()
      await userEvent.click(screen.getByRole('button', { name: 'Allow import' }))
      await waitFor(() => expect(mockConnectImport).toHaveBeenCalledWith('/settings#google-import'))
      // The redirect is rethrown for Next to follow; no failure copy shows.
      expect(screen.queryByText(GENERIC_ERROR)).not.toBeInTheDocument()
    })

    it('hides the calendar list even when rows are stored', () => {
      renderSection(ROWS, false)
      expect(screen.queryByRole('checkbox')).not.toBeInTheDocument()
      expect(screen.queryByRole('button', { name: 'Sync now' })).not.toBeInTheDocument()
    })

    it('says so generically when the connect fails', async () => {
      mockConnectImport.mockRejectedValue(new Error('Too many requests'))
      renderSection([], false)
      await userEvent.click(screen.getByRole('button', { name: 'Allow import' }))
      await waitFor(() => expect(statusLine()).toHaveTextContent(GENERIC_ERROR))
    })
  })

  describe('with the scopes and no calendars yet', () => {
    it('loads the calendar list, then refreshes the page', async () => {
      mockRefreshList.mockResolvedValue({ data: { calendars: 3 } })
      renderSection([])
      await userEvent.click(screen.getByRole('button', { name: 'Load calendars' }))
      await waitFor(() => expect(statusLine()).toHaveTextContent('Found 3 calendars.'))
      expect(mockRefreshList).toHaveBeenCalledWith()
      expect(mockRouterRefresh).toHaveBeenCalled()
    })

    it("shows the action's refusal", async () => {
      mockRefreshList.mockResolvedValue({
        error: 'Allow import from Google Calendar first',
        code: 'not_connected',
      })
      renderSection([])
      await userEvent.click(screen.getByRole('button', { name: 'Load calendars' }))
      await waitFor(() =>
        expect(statusLine()).toHaveTextContent('Allow import from Google Calendar first'),
      )
    })

    it("says Google Calendar access isn't set up when Google has the API off (#656)", async () => {
      mockRefreshList.mockResolvedValue({
        error: "Google Calendar access isn't set up for Cybond yet.",
        code: 'not_set_up',
      })
      renderSection([])
      await userEvent.click(screen.getByRole('button', { name: 'Load calendars' }))
      await waitFor(() =>
        expect(statusLine()).toHaveTextContent(
          "Google Calendar access isn't set up for Cybond yet.",
        ),
      )
      expect(statusLine()).not.toHaveTextContent('Could not load your calendars')
      expect(mockRouterRefresh).toHaveBeenCalled()
    })

    it('shows a generic error when the action throws', async () => {
      mockRefreshList.mockRejectedValue(new Error('network'))
      renderSection([])
      await userEvent.click(screen.getByRole('button', { name: 'Load calendars' }))
      await waitFor(() => expect(statusLine()).toHaveTextContent(GENERIC_ERROR))
      expect(mockRouterRefresh).toHaveBeenCalled()
    })

    // Nothing ran, and a refresh from an older build's tab hard-reloads it,
    // which would drop the notice and any unsaved Settings edits (#49). The
    // status line keeps what it last said.
    it.each([
      [
        'an older build',
        new UnrecognizedActionError('Server Action not found'),
        STALE_BUILD_NOTICE,
      ],
      ['an ended session', new Error('Unauthorized'), SIGNED_OUT_NOTICE],
    ])(
      'shows only the notice for %s, keeping the status and not refreshing',
      async (_, error, notice) => {
        mockRefreshList
          .mockResolvedValueOnce({ data: { calendars: 3 } })
          .mockRejectedValueOnce(error)
        renderSection([])
        await userEvent.click(screen.getByRole('button', { name: 'Load calendars' }))
        await waitFor(() => expect(statusLine()).toHaveTextContent('Found 3 calendars.'))
        expect(mockRouterRefresh).toHaveBeenCalledTimes(1)

        await userEvent.click(screen.getByRole('button', { name: 'Load calendars' }))
        await waitFor(() => expect(mockToastError).toHaveBeenCalledWith(notice, expect.anything()))
        expect(mockToastError).toHaveBeenCalledTimes(1)
        expect(statusLine()).toHaveTextContent('Found 3 calendars.')
        expect(mockRouterRefresh).toHaveBeenCalledTimes(1)
      },
    )
  })

  describe('with calendars', () => {
    it('lists one checkbox per calendar, ticked when selected', () => {
      renderSection()
      expect(screen.getByRole('checkbox', { name: 'Ada Lovelace' })).toBeChecked()
      expect(screen.getByRole('checkbox', { name: 'Team' })).not.toBeChecked()
      expect(screen.getByRole('checkbox', { name: 'Broken' })).toBeChecked()
    })

    it('disables a free/busy calendar and says why', () => {
      renderSection()
      const busy = screen.getByRole('checkbox', { name: 'Busy times' })
      expect(busy).toBeDisabled()
      expect(busy).toHaveAccessibleDescription(
        "Shows only free and busy times, so its events can't be imported.",
      )
    })

    it('marks a read-only calendar not recommended and says why, still pickable', () => {
      renderSection([HOLIDAYS, { ...SHARED_SYNCED, isPrimary: true }])
      const holidays = screen.getByRole('checkbox', { name: 'Holidays' })
      expect(holidays).toBeEnabled()
      expect(holidays).not.toBeChecked()
      expect(holidays).toHaveAccessibleDescription(
        'Not recommended: read-only, its events are changed elsewhere · Not imported',
      )
      // The reason sits beside the sync state, never in place of it.
      expect(screen.getByRole('checkbox', { name: 'Shared' })).toHaveAccessibleDescription(
        'Primary · Not recommended: read-only, its events are changed elsewhere · Checked Dec 9, 2026, 8:00 AM',
      )
    })

    it('leaves the note off a calendar the person can change', () => {
      renderSection()
      for (const name of ['Ada Lovelace', 'Team', 'Broken']) {
        const description = screen.getByRole('checkbox', { name }).getAttribute('aria-describedby')
        expect(document.getElementById(description ?? '')).not.toHaveTextContent('Not recommended')
      }
    })

    it("describes each calendar's last sync", () => {
      renderSection()
      expect(screen.getByRole('checkbox', { name: 'Ada Lovelace' })).toHaveAccessibleDescription(
        'Primary · Checked Dec 10, 2026, 3:00 PM · 3 added, 1 updated',
      )
      expect(screen.getByRole('checkbox', { name: 'Team' })).toHaveAccessibleDescription(
        'Not imported',
      )
      expect(screen.getByRole('checkbox', { name: 'Broken' })).toHaveAccessibleDescription(
        'The last sync failed. Try Sync now.',
      )
    })

    // #413: the note shows the last change, and the last check beside it.
    it('shows the last change with its time beside the last check', () => {
      renderSection([
        {
          ...PRIMARY,
          lastSyncedAt: new Date('2026-12-20T10:00:00Z'),
          lastSummary: {
            created: 12,
            updated: 0,
            removed: 0,
            fallbackEvents: 0,
            fallbackMasters: 0,
            changedAt: '2026-12-01T09:30:00.000Z',
          },
        },
      ])
      expect(screen.getByRole('checkbox', { name: 'Ada Lovelace' })).toHaveAccessibleDescription(
        'Primary · Checked Dec 20, 2026, 10:00 AM · Last change Dec 1, 2026, 9:30 AM: 12 added',
      )
    })

    it('shows no second time when the last change was the last check', () => {
      renderSection([
        {
          ...PRIMARY,
          lastSyncedAt: new Date('2026-12-20T10:00:00Z'),
          lastSummary: {
            created: 3,
            updated: 0,
            removed: 0,
            fallbackEvents: 0,
            fallbackMasters: 0,
            changedAt: '2026-12-20T10:00:00.000Z',
          },
        },
      ])
      expect(screen.getByRole('checkbox', { name: 'Ada Lovelace' })).toHaveAccessibleDescription(
        'Primary · Checked Dec 20, 2026, 10:00 AM · 3 added',
      )
    })

    it('says "No changes" for a run that changed nothing', () => {
      renderSection([
        {
          ...PRIMARY,
          lastSummary: {
            created: 0,
            updated: 0,
            removed: 0,
            fallbackEvents: 0,
            fallbackMasters: 0,
            changedAt: '2026-12-10T15:00:00.000Z',
          },
        },
      ])
      expect(screen.getByRole('checkbox', { name: 'Ada Lovelace' })).toHaveAccessibleDescription(
        'Primary · Checked Dec 10, 2026, 3:00 PM · No changes',
      )
    })

    // #407 review: a run that outlived its own lease names the cause, not a bare failure.
    it('says a calendar whose last sync ran out of time saved nothing', () => {
      renderSection([{ ...BROKEN, lastError: SYNC_LEASE_EXPIRED_ERROR }])
      expect(screen.getByRole('checkbox', { name: 'Broken' })).toHaveAccessibleDescription(
        'The last sync ran out of time and saved nothing. Try Sync now.',
      )
    })

    it('says a picked calendar has not synced yet, in 24-hour time once it has', () => {
      render(
        <GoogleImportSection
          importAllowed
          calendars={[
            { ...TEAM, selected: true },
            { ...PRIMARY, lastSummary: null },
          ]}
          timeZone="UTC"
          use24h
        />,
      )
      expect(screen.getByRole('checkbox', { name: 'Team' })).toHaveAccessibleDescription(
        'Not synced yet',
      )
      expect(screen.getByRole('checkbox', { name: 'Ada Lovelace' })).toHaveAccessibleDescription(
        'Primary · Checked Dec 10, 2026, 15:00',
      )
    })

    it('picks a calendar on its own save, then refreshes the page', async () => {
      mockSelect.mockResolvedValue({ data: null })
      renderSection()
      await userEvent.click(screen.getByRole('checkbox', { name: 'Team' }))
      await waitFor(() => expect(mockRouterRefresh).toHaveBeenCalled())
      expect(mockSelect).toHaveBeenCalledWith({ calendarId: TEAM.calendarId, selected: true })
      expect(statusLine()).toHaveTextContent('')
    })

    it('unpicks a calendar', async () => {
      mockSelect.mockResolvedValue({ data: null })
      renderSection()
      await userEvent.click(screen.getByRole('checkbox', { name: 'Ada Lovelace' }))
      await waitFor(() => expect(mockRouterRefresh).toHaveBeenCalled())
      expect(mockSelect).toHaveBeenCalledWith({ calendarId: PRIMARY.calendarId, selected: false })
    })

    it("shows a refused pick's reason", async () => {
      mockSelect.mockResolvedValue({
        error: 'Could not save your choice, try again',
        code: 'failed',
      })
      renderSection()
      await userEvent.click(screen.getByRole('checkbox', { name: 'Team' }))
      await waitFor(() =>
        expect(statusLine()).toHaveTextContent('Could not save your choice, try again'),
      )
    })

    it('offers Restore only for a calendar that has synced', () => {
      renderSection()
      expect(
        screen.getByRole('button', { name: 'Restore removed events from Ada Lovelace' }),
      ).toBeInTheDocument()
      expect(
        screen.queryByRole('button', { name: 'Restore removed events from Team' }),
      ).not.toBeInTheDocument()
    })

    it('restores one calendar and says when the events come back', async () => {
      mockRestore.mockResolvedValue({ data: null })
      renderSection()
      await userEvent.click(
        screen.getByRole('button', { name: 'Restore removed events from Ada Lovelace' }),
      )
      await waitFor(() =>
        expect(statusLine()).toHaveTextContent(
          'Events removed from Ada Lovelace come back at the next sync.',
        ),
      )
      expect(mockRestore).toHaveBeenCalledWith({ calendarId: PRIMARY.calendarId })
      expect(mockRouterRefresh).toHaveBeenCalled()
    })

    it("shows a refused restore's reason", async () => {
      mockRestore.mockResolvedValue({ error: 'Restore failed, try again', code: 'failed' })
      renderSection()
      await userEvent.click(
        screen.getByRole('button', { name: 'Restore removed events from Ada Lovelace' }),
      )
      await waitFor(() => expect(statusLine()).toHaveTextContent('Restore failed, try again'))
    })

    it('syncs now and reports the tally', async () => {
      mockSyncNow.mockResolvedValue({ data: { synced: 2, failed: 1, skipped: 0, lostLease: 0 } })
      renderSection()
      await userEvent.click(screen.getByRole('button', { name: 'Sync now' }))
      await waitFor(() => expect(statusLine()).toHaveTextContent('2 calendars synced, 1 failed.'))
      expect(mockSyncNow).toHaveBeenCalledWith()
      expect(mockRouterRefresh).toHaveBeenCalled()
    })

    it("shows a refused sync's reason", async () => {
      mockSyncNow.mockResolvedValue({
        error: 'Too many requests, try again shortly',
        code: 'rate_limited',
      })
      renderSection()
      await userEvent.click(screen.getByRole('button', { name: 'Sync now' }))
      await waitFor(() =>
        expect(statusLine()).toHaveTextContent('Too many requests, try again shortly'),
      )
    })

    it('refreshes the list from Google', async () => {
      mockRefreshList.mockResolvedValue({ data: { calendars: 1 } })
      renderSection()
      await userEvent.click(screen.getByRole('button', { name: 'Refresh list' }))
      await waitFor(() => expect(statusLine()).toHaveTextContent('Found 1 calendar.'))
    })

    it('keeps the buttons in one group under the list', () => {
      renderSection()
      const list = screen.getByRole('list', { name: 'Google calendars' })
      expect(within(list).getAllByRole('listitem')).toHaveLength(ROWS.length)
      expect(within(list).queryByRole('button', { name: 'Sync now' })).not.toBeInTheDocument()
    })
  })

  // cybond-specs#62: the same section, in Outlook's words.
  describe('for Outlook', () => {
    const OUTLOOK = { ...TEAM, calendarId: 'outlook:team' }

    function renderOutlook(calendars: readonly ImportCalendarView[]): void {
      render(
        <GoogleImportSection
          provider="outlook"
          importAllowed
          calendars={calendars}
          timeZone="UTC"
          use24h={false}
        />,
      )
    }

    it('names Outlook throughout, anchored at #outlook-import', () => {
      renderOutlook([OUTLOOK])
      const section = screen.getByRole('region', { name: 'Import from Outlook Calendar' })
      expect(section).toHaveAttribute('id', 'outlook-import')
      expect(screen.getByRole('list', { name: 'Outlook calendars' })).toBeInTheDocument()
      expect(section).toHaveTextContent('follow their changes in Outlook.')
      expect(section).not.toHaveTextContent(/google/i)
    })

    it('loads the list of Outlook calendars, not of Google’s', async () => {
      mockRefreshOutlook.mockResolvedValue({ data: { calendars: 2 } })
      renderOutlook([])
      expect(screen.getByText(/your Outlook calendars to pick/)).toBeInTheDocument()
      await userEvent.click(screen.getByRole('button', { name: 'Load calendars' }))
      await waitFor(() => expect(statusLine()).toHaveTextContent('Found 2 calendars.'))
      expect(mockRefreshOutlook).toHaveBeenCalledExactlyOnceWith()
      expect(mockRefreshList).not.toHaveBeenCalled()
    })

    it('has no axe violations in dark and light themes', async () => {
      renderOutlook([OUTLOOK])
      for (const theme of ['dark', 'light']) {
        document.documentElement.className = theme
        expect(await axe(document.body)).toHaveNoViolations()
      }
    })
  })

  it('has no axe violations in dark and light themes, listed, empty and before consent', async () => {
    for (const [calendars, allowed] of [
      [ROWS, true],
      [[], true],
      [[], false],
    ] as const) {
      const { unmount } = renderSection(calendars, allowed)
      for (const theme of ['dark', 'light']) {
        document.documentElement.className = theme
        expect(await axe(document.body)).toHaveNoViolations()
      }
      unmount()
    }
  })
})
