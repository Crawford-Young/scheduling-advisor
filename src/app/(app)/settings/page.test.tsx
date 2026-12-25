import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { axe } from 'jest-axe'
import SettingsPage, { maxDuration } from './page'
import SettingsLoading from './loading'
import { SETTINGS_MAX_DURATION_S } from '@/lib/google-import'

const authMock = vi.hoisted(() => vi.fn())
const findUserMock = vi.hoisted(() => vi.fn())

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>()
  return {
    ...actual,
    ViewTransition: ({ children }: { readonly children: React.ReactNode }) => <>{children}</>,
  }
})

// StaggerReveal's motion animations reject with AbortError when happy-dom
// cancels them after a test; the reveal is presentation only.
vi.mock('@/lib/ui', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/ui')>()),
  StaggerReveal: ({
    children,
    className,
  }: {
    readonly children: React.ReactNode
    readonly className?: string
  }) => <div className={className}>{children}</div>,
}))

vi.mock('@/auth', () => ({ auth: () => authMock() }))
vi.mock('@/db', () => ({ db: { query: { users: { findFirst: () => findUserMock() } } } }))
vi.mock('next/navigation', () => ({
  redirect: vi.fn(() => {
    throw new Error('REDIRECT')
  }),
  useRouter: () => ({ refresh: vi.fn() }),
}))
const prefsMock = vi.hoisted(() => vi.fn(async (): Promise<unknown> => null))
vi.mock('@/server/queries/calendar-prefs', () => ({ getCalendarPrefs: () => prefsMock() }))
vi.mock('@/env', () => ({ env: { NEXT_PUBLIC_VAPID_PUBLIC_KEY: 'BAEC_v8' } }))
const connectionMock = vi.hoisted(() => vi.fn(async (): Promise<string> => 'not_connected'))
const importScopesMock = vi.hoisted(() =>
  vi.fn<(userId: string) => Promise<boolean>>(async () => false),
)
vi.mock('@/server/queries/google-calendar-connection', () => ({
  getCalendarConnection: () => connectionMock(),
  hasGoogleImportScopes: (userId: string) => importScopesMock(userId),
}))
const outlookMock = vi.hoisted(() =>
  vi.fn<(userId: string) => Promise<string | null>>(async () => null),
)
vi.mock('@/server/queries/outlook-connection', () => ({
  getOutlookConnection: (userId: string) => outlookMock(userId),
}))
const listOutlookMock = vi.hoisted(() =>
  vi.fn<(userId: string) => Promise<unknown[]>>(async () => []),
)
const hasSelectedOutlookMock = vi.hoisted(() =>
  vi.fn<(userId: string) => Promise<boolean>>(async () => false),
)
const listImportCalendarsMock = vi.hoisted(() =>
  vi.fn<(userId: string) => Promise<unknown[]>>(async () => []),
)
const hasSelectedMock = vi.hoisted(() =>
  vi.fn<(userId: string) => Promise<boolean>>(async () => false),
)
vi.mock('@/server/google-import/manage', () => ({
  listImportCalendars: (userId: string, provider: string) =>
    provider === 'outlook' ? listOutlookMock(userId) : listImportCalendarsMock(userId),
  hasSelectedImportCalendars: (userId: string, provider: string) =>
    provider === 'outlook' ? hasSelectedOutlookMock(userId) : hasSelectedMock(userId),
}))
vi.mock('@/server/actions/google-import', () => ({
  refreshGoogleImportCalendars: vi.fn(),
  refreshOutlookImportCalendars: vi.fn(),
  setGoogleImportCalendarSelected: vi.fn(),
  syncGoogleImportNow: vi.fn(),
  restoreGoogleImport: vi.fn(),
}))
vi.mock('@/server/actions/profile', () => ({ updateProfile: vi.fn(), setUsername: vi.fn() }))
vi.mock('@/server/actions/day-ratings', () => ({ setBirthYear: vi.fn() }))
vi.mock('@/server/actions/time-zone', () => ({ setTimeZone: vi.fn() }))
vi.mock('@/server/actions/calendar-prefs', () => ({
  setCalendarWindow: vi.fn(),
  setRemindersEnabled: vi.fn(),
}))
vi.mock('@/server/actions/google-calendar', () => ({
  connectGoogleCalendar: vi.fn(),
  connectGoogleCalendarImport: vi.fn(),
  disconnectGoogleCalendar: vi.fn(),
}))
vi.mock('@/server/actions/outlook-calendar', () => ({
  connectOutlookCalendar: vi.fn(),
  disconnectOutlookCalendar: vi.fn(),
}))
const listConnectionsMock = vi.hoisted(() =>
  vi.fn<(userId: string) => Promise<unknown[]>>(async () => []),
)
vi.mock('@/server/oauth/store', () => ({
  listConnections: (userId: string) => listConnectionsMock(userId),
}))
const balanceMock = vi.hoisted(() => vi.fn(async () => 0))
vi.mock('@/server/queries/tokens', () => ({ getTokenBalance: balanceMock }))
vi.mock('@/server/actions/account', () => ({ deleteMyAccount: vi.fn() }))
vi.mock('@/server/actions/oauth-connections', () => ({ revokeConnection: vi.fn() }))
vi.mock('@/server/viewer-zone', () => ({ getViewerTimeZone: async () => 'America/Los_Angeles' }))

beforeAll(() => {
  Element.prototype.scrollIntoView = vi.fn()
})

afterEach(() => {
  document.documentElement.className = ''
})

async function renderPage(
  user: Record<string, unknown> = {},
  searchParams: { readonly from?: string; readonly connect?: string; readonly left?: string } = {},
): Promise<void> {
  authMock.mockResolvedValue({ user: { id: 'user-1' } })
  findUserMock.mockResolvedValue({ name: 'Ada', bio: '', username: 'ada', ...user })
  // AppShell's <main> is the scroll container the page renders into.
  render(<main>{await SettingsPage({ searchParams: Promise.resolve(searchParams) })}</main>)
}

function headingLevels(): number[] {
  return screen.getAllByRole('heading').map((heading) => Number(heading.tagName.slice(1)))
}

describe('SettingsPage', () => {
  // cybond-specs#44: the import picker shows only while Google Calendar is connected.
  describe('Import from Google Calendar', () => {
    const TEAM = {
      calendarId: 'team@group.calendar.google.com',
      summary: 'Team',
      accessRole: 'writer',
      isPrimary: false,
      selected: true,
      lastSyncedAt: null,
      lastError: null,
      lastSummary: null,
    }

    beforeEach(() => {
      listImportCalendarsMock.mockClear()
      importScopesMock.mockClear()
      hasSelectedMock.mockClear()
    })

    it('is absent, and nothing is read, while Google Calendar is not connected', async () => {
      await renderPage()
      expect(
        screen.queryByRole('region', { name: 'Import from Google Calendar' }),
      ).not.toBeInTheDocument()
      expect(listImportCalendarsMock).not.toHaveBeenCalled()
      expect(importScopesMock).not.toHaveBeenCalled()
    })

    it("lists the session user's calendars once the import is allowed", async () => {
      connectionMock.mockResolvedValueOnce('connected')
      importScopesMock.mockResolvedValueOnce(true)
      listImportCalendarsMock.mockResolvedValueOnce([TEAM])
      await renderPage()
      const section = screen.getByRole('region', { name: 'Import from Google Calendar' })
      expect(within(section).getByRole('checkbox', { name: 'Team' })).toBeChecked()
      expect(listImportCalendarsMock).toHaveBeenCalledWith('user-1')
      expect(importScopesMock).toHaveBeenCalledWith('user-1')
    })

    it('asks to allow import when the grant lacks the read scopes', async () => {
      connectionMock.mockResolvedValueOnce('connected')
      await renderPage()
      const section = screen.getByRole('region', { name: 'Import from Google Calendar' })
      expect(within(section).getByRole('button', { name: 'Allow import' })).toBeInTheDocument()
    })

    it('asks about imported events on Disconnect only when calendars are stored', async () => {
      connectionMock.mockResolvedValueOnce('connected')
      importScopesMock.mockResolvedValueOnce(true)
      listImportCalendarsMock.mockResolvedValueOnce([TEAM])
      await renderPage()
      const integrations = screen.getByRole('region', { name: 'Integrations' })
      fireEvent.click(within(integrations).getByRole('button', { name: 'Disconnect' }))
      expect(
        await screen.findByRole('alertdialog', { name: 'Disconnect Google Calendar?' }),
      ).toBeInTheDocument()
    })
  })

  // cybond-specs#62: null while Outlook is not offered, and then named nowhere.
  describe('Outlook Calendar', () => {
    const WORK = {
      calendarId: 'outlook:work',
      summary: 'Work',
      accessRole: 'owner',
      isPrimary: true,
      selected: true,
      lastSyncedAt: null,
      lastError: null,
      lastSummary: null,
    }
    const IMPORT = { name: 'Import from Outlook Calendar' }

    beforeEach(() => {
      outlookMock.mockClear()
      listOutlookMock.mockClear()
      hasSelectedOutlookMock.mockClear()
    })

    it('is nowhere on the page, and nothing of it is read, while it is not offered', async () => {
      await renderPage({}, { connect: 'outlook-cancelled' })
      expect(outlookMock).toHaveBeenCalledExactlyOnceWith('user-1')
      expect(document.body.textContent).not.toMatch(/outlook|microsoft/i)
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
      expect(listOutlookMock).not.toHaveBeenCalled()
      expect(hasSelectedOutlookMock).not.toHaveBeenCalled()
    })

    it('has a row but no picker until it is connected', async () => {
      outlookMock.mockResolvedValueOnce('not_connected')
      await renderPage()
      expect(
        screen.getByText(/^Not connected\. Import events from the Outlook/),
      ).toBeInTheDocument()
      expect(screen.queryByRole('region', IMPORT)).not.toBeInTheDocument()
      expect(listOutlookMock).not.toHaveBeenCalled()
      expect(hasSelectedOutlookMock).toHaveBeenCalledExactlyOnceWith('user-1')
    })

    it('offers to stop an import that outlived its connection', async () => {
      outlookMock.mockResolvedValueOnce('not_connected')
      hasSelectedOutlookMock.mockResolvedValueOnce(true)
      await renderPage()
      fireEvent.click(screen.getByRole('button', { name: 'Stop the import' }))
      expect(
        await screen.findByRole('alertdialog', { name: 'Stop the Outlook Calendar import?' }),
      ).toBeInTheDocument()
    })

    it('says why a connect to it did not work', async () => {
      outlookMock.mockResolvedValueOnce('not_connected')
      await renderPage({}, { connect: 'outlook-cancelled' })
      expect(screen.getByRole('alert')).toHaveTextContent('You cancelled at Microsoft')
    })

    it("lists the session user's Outlook calendars, with no permission left to allow", async () => {
      outlookMock.mockResolvedValueOnce('connected')
      listOutlookMock.mockResolvedValueOnce([WORK])
      await renderPage()
      const section = screen.getByRole('region', IMPORT)
      expect(within(section).getByRole('checkbox', { name: 'Work' })).toBeChecked()
      expect(within(section).queryByRole('button', { name: 'Allow import' })).toBeNull()
      expect(listOutlookMock).toHaveBeenCalledExactlyOnceWith('user-1')
      // The body: axe given the whole document rewrites it, and this page would never unmount.
      expect(await axe(document.body)).toHaveNoViolations()
    })
  })

  it('says why a connect that led back here did not work, and nothing for a made-up reason', async () => {
    await renderPage({}, { connect: 'cancelled' })
    expect(screen.getByRole('alert')).toHaveTextContent(
      'You cancelled at Google, so nothing changed.',
    )
    cleanup()
    await renderPage({}, { connect: 'no-access', left: '1' })
    expect(screen.getByRole('alert')).toHaveTextContent(/Google may still list Cybond/)
    cleanup()
    await renderPage({}, { connect: 'made-up' })
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  // #407: calendars still selected while Google is not connected (a disconnect
  // whose import step failed, or an old refused grant). Reconnect, and stopping
  // the import (keep or remove the imported events), stay reachable.
  describe('Not connected with calendars still selected', () => {
    const STOP = 'Stop the import'
    beforeEach(() => hasSelectedMock.mockClear())

    it('offers Reconnect, and stopping the import with its question, while not connected', async () => {
      hasSelectedMock.mockResolvedValueOnce(true)
      await renderPage()
      expect(hasSelectedMock).toHaveBeenCalledWith('user-1')
      const integrations = screen.getByRole('region', { name: 'Integrations' })
      expect(within(integrations).getByRole('button', { name: 'Reconnect' })).toBeInTheDocument()
      fireEvent.click(within(integrations).getByRole('button', { name: STOP }))
      expect(
        await screen.findByRole('alertdialog', { name: 'Stop the Google Calendar import?' }),
      ).toBeInTheDocument()
    })

    it('offers nothing when no calendar is still selected', async () => {
      await renderPage()
      expect(screen.queryByRole('button', { name: STOP })).not.toBeInTheDocument()
    })

    it('is not read while Google Calendar is connected', async () => {
      connectionMock.mockResolvedValueOnce('connected')
      await renderPage()
      expect(hasSelectedMock).not.toHaveBeenCalled()
      expect(screen.queryByRole('button', { name: STOP })).not.toBeInTheDocument()
    })
  })

  // #407 review: Sync now and a pick's first sync are this page's server
  // actions, and the function dies at its maxDuration counted from the
  // request's start. Their rounds end every lease before that deadline, so they
  // take it from SETTINGS_MAX_DURATION_S, which this pins the page's export to.
  it('pins its maxDuration to the one its import rounds take their deadline from', () => {
    const SIXTY_SECONDS = 60
    expect(maxDuration).toBe(SETTINGS_MAX_DURATION_S)
    expect(SETTINGS_MAX_DURATION_S).toBe(SIXTY_SECONDS)
  })

  it('shows the Reminders switch off when there are no saved prefs', async () => {
    await renderPage()
    expect(screen.getByRole('switch', { name: 'Reminders' })).toHaveAttribute(
      'aria-checked',
      'false',
    )
  })

  it('shows the saved Reminders flag', async () => {
    prefsMock.mockResolvedValueOnce({ remindersEnabled: true })
    await renderPage()
    expect(screen.getByRole('switch', { name: 'Reminders' })).toHaveAttribute(
      'aria-checked',
      'true',
    )
  })

  // cybond-specs#34: the private birth year behind the life-in-weeks view.
  it('fills Birth year from the saved year', async () => {
    await renderPage({ birthYear: 1990 })
    expect(screen.getByLabelText('Birth year')).toHaveValue('1990')
  })

  it('leaves Birth year empty when none is saved', async () => {
    await renderPage({ birthYear: null })
    expect(screen.getByLabelText('Birth year')).toHaveValue('')
  })

  // cybond-specs#39: the saved display units seed the unit selects.
  it('shows the saved weight and distance units', async () => {
    await renderPage({ massUnit: 'lb', distanceUnit: 'mi' })
    expect(screen.getByRole('combobox', { name: 'Weight unit' })).toHaveTextContent('lb')
    expect(screen.getByRole('combobox', { name: 'Distance unit' })).toHaveTextContent('mi')
  })

  // #362: the stored users.timezone, not the browser's tz cookie.
  it('shows the stored time zone in its canonical spelling', async () => {
    await renderPage({ timezone: 'Asia/Calcutta' })
    expect(screen.getByRole('combobox', { name: 'Time zone' })).toHaveTextContent('Asia/Kolkata')
  })

  it.each(['UTC', 'Etc/UTC'])(
    'shows UTC for the stored %s, the unset default or a chosen UTC',
    async (timezone) => {
      await renderPage({ timezone })
      expect(screen.getByRole('combobox', { name: 'Time zone' })).toHaveTextContent('UTC')
    },
  )

  it('shows UTC when the stored zone names none', async () => {
    await renderPage({ timezone: 'UTC+2' })
    expect(screen.getByRole('combobox', { name: 'Time zone' })).toHaveTextContent('UTC')
  })

  // #369: a hand-written raw offset shows as the zone the MCP uses, not as unset.
  it('shows a stored raw offset as Intl spells it', async () => {
    await renderPage({ timezone: '-0500' })
    expect(screen.getByRole('combobox', { name: 'Time zone' })).toHaveTextContent('-05:00')
  })

  it('falls back to kg and km with no user row', async () => {
    findUserMock.mockResolvedValueOnce(undefined)
    await renderPage()
    expect(screen.getByRole('combobox', { name: 'Weight unit' })).toHaveTextContent('kg')
    expect(screen.getByRole('combobox', { name: 'Distance unit' })).toHaveTextContent('km')
  })

  it('has one page heading, "Settings"', async () => {
    await renderPage()
    expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1)
    expect(screen.getByRole('heading', { level: 1, name: 'Settings' })).toBeInTheDocument()
  })

  // Settings is a sidebar page: it has a back link only when a link named its origin.
  it('has no back link on a visit with no origin', async () => {
    await renderPage()
    expect(screen.queryByRole('link', { name: 'Me' })).toBeNull()
    expect(screen.queryByRole('link', { name: 'Calendar' })).toBeNull()
  })

  it('leads with a way back to Me, above the heading, when Me sent the person here', async () => {
    await renderPage({}, { from: 'me' })
    const back = screen.getByRole('link', { name: 'Me' })
    expect(back).toHaveAttribute('href', '/me')
    expect(
      back.compareDocumentPosition(screen.getByRole('heading', { level: 1 })) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy()
  })

  it('goes back to the Calendar when the calendar sent the person here', async () => {
    await renderPage({}, { from: 'calendar' })
    expect(screen.getByRole('link', { name: 'Calendar' })).toHaveAttribute('href', '/calendar')
    expect(screen.queryByRole('link', { name: 'Me' })).toBeNull()
  })

  // Short sections fit without a jump nav: the strip cost a row of
  // chrome on every scroll and duplicated the headings.
  it('has no section nav', async () => {
    await renderPage()
    expect(screen.queryByRole('navigation')).toBeNull()
  })

  it('sets the page in one form-width column', async () => {
    await renderPage()
    const heading = screen.getByRole('heading', { level: 1 })
    expect(heading.parentElement).toHaveClass('mx-auto', 'max-w-2xl')
  })

  // The bar's sticky containing block must span the whole page, Integrations
  // included, or it stops pinning before the end of the scroll.
  it('shows the save bar after every section, Integrations included', async () => {
    await renderPage()
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Ada L' } })
    const bar = screen.getByRole('group', { name: 'Unsaved changes' })
    const integrations = document.getElementById('integrations') as HTMLElement
    expect(
      integrations.compareDocumentPosition(bar) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy()
  })

  // Its own dialog confirms it, so it stands apart from what Save covers.
  it('ends with Delete account', async () => {
    await renderPage()
    const sections = document.querySelectorAll('section')
    expect(sections[sections.length - 1]).toHaveAccessibleName('Delete account')
  })

  async function openDeleteDialog(): Promise<HTMLElement> {
    fireEvent.click(screen.getByRole('button', { name: 'Delete account' }))
    return screen.findByRole('alertdialog')
  }

  const CUSTOMER = 'cus_1'
  it.each([
    ['starter', CUSTOMER, 0, /Your subscription ends now\. There's/],
    ['pro', CUSTOMER, 40, /Your subscription ends now\. Your 40 unused tokens are lost\./],
    [null, null, 40, /undo this\.\s*Your 40 unused tokens are lost\./],
    // A failed payment or an ended plan leaves the customer and no plan.
    [null, CUSTOMER, 0, /undo this\.\s*Any subscription you still have ends now\. There's/],
    // A plan that was given, not paid for, is no subscription.
    ['comped', null, 0, /undo this\.$/],
    ['comped', CUSTOMER, 0, /undo this\.\s*Any subscription you still have ends now\./],
    [null, null, 0, /undo this\.$/],
  ])(
    'says in the delete dialog what applies on plan %s, customer %s, %i credits',
    async (plan, stripeCustomerId, credits, text) => {
      balanceMock.mockResolvedValueOnce(credits)
      await renderPage({ plan, stripeCustomerId })
      expect(balanceMock).toHaveBeenCalledWith('user-1')
      const dialog = await openDeleteDialog()
      expect(dialog).toHaveAccessibleDescription(text)
      expect(within(dialog).getByRole('textbox', { name: 'Type ada to confirm' })).toBeVisible()
    },
  )

  it.each([
    ['connected', false, true],
    // Disconnected, with a calendar still picked for import.
    ['not_connected', true, true],
    ['not_connected', false, false],
  ])(
    'says that Google events stay: %s, still importing %s -> %s',
    async (status, stillImporting, says) => {
      connectionMock.mockResolvedValueOnce(status)
      // Read only while not connected.
      if (status === 'not_connected') hasSelectedMock.mockResolvedValueOnce(stillImporting)
      await renderPage()
      const text = (await openDeleteDialog()).textContent!
      expect(text.includes('Events in your Google Calendar stay there.')).toBe(says)
    },
  )

  it.each([
    ['connected', false, true],
    ['reconnect_needed', true, true],
    ['reconnect_needed', false, false],
    ['not_connected', true, true],
    ['not_connected', false, false],
    // Not offered.
    [null, false, false],
  ])(
    'says that Outlook events stay: %s, still importing %s -> %s',
    async (status, stillImporting, says) => {
      outlookMock.mockResolvedValueOnce(status)
      if (stillImporting) hasSelectedOutlookMock.mockResolvedValueOnce(true)
      await renderPage()
      const text = (await openDeleteDialog()).textContent!
      expect(text.includes('Events in your Outlook Calendar stay there.')).toBe(says)
      expect(text).not.toContain('Google Calendar stay')
    },
  )

  it('titles each section one level under the page heading', async () => {
    await renderPage()
    for (const name of ['Profile', 'Calendar', 'Integrations', 'Connected apps', 'My templates']) {
      expect(screen.getByRole('heading', { level: 2, name })).toBeInTheDocument()
    }
  })

  // loading.tsx draws the page's sections as skeletons, one group per section.
  // It drifted once (My templates was added without it). Row counts depend on
  // the user's data, so only the groups are pinned.
  it('is mirrored by loading.tsx: one skeleton group per section', async () => {
    await renderPage()
    const sectionCount = document.querySelectorAll('section').length
    cleanup()

    const { container } = render(<SettingsLoading />)
    expect(container.querySelectorAll('.space-y-6 > div')).toHaveLength(sectionCount)
  })

  it('leads its skeleton with the title, with none for a back link', () => {
    const { container } = render(<SettingsLoading />)
    expect(container.querySelector('.w-16')).toBeNull()
  })

  // #128: a browser-local choice, one row inside the Profile card — no card,
  // heading or tab of its own.
  it('offers the Show intro animation switch in the Profile section', async () => {
    await renderPage()
    const profile = document.getElementById('profile') as HTMLElement
    expect(
      within(profile).getByRole('switch', { name: 'Show intro animation' }),
    ).toBeInTheDocument()
    expect(within(profile).getAllByRole('heading')).toHaveLength(1)
    expect(screen.queryByRole('heading', { name: 'Appearance' })).toBeNull()
  })

  // Disconnect is its own action: the section sits with the others but holds
  // nothing the sticky Save sends.
  it("lists the session user's connected apps in the viewer's zone", async () => {
    listConnectionsMock.mockResolvedValueOnce([
      {
        grantId: '1a000000-0000-4000-8000-00000000001a',
        clientName: 'Claude',
        redirectHost: 'claude.ai',
        scopes: ['cybond.read'],
        connectedAt: new Date('2026-12-01T03:00:00Z'),
        lastUsedAt: null,
        activity: [],
      },
    ])
    await renderPage()
    expect(listConnectionsMock).toHaveBeenCalledWith('user-1')
    const section = document.getElementById('connected-apps') as HTMLElement
    expect(section).toHaveTextContent('Claude')
    expect(section).toHaveTextContent('Connected Nov 30, 2026')
    expect(screen.queryByRole('group', { name: 'Unsaved changes' })).toBeNull()
  })

  // #828: templates are made and edited on their own page; Settings keeps the anchor as one link.
  // That Settings reads no templates is held by tests/unit/event-templates-privacy.test.ts.
  it('links My templates to the Templates page', async () => {
    await renderPage()
    const section = document.getElementById('templates') as HTMLElement
    expect(within(section).getByRole('link', { name: 'Templates' })).toHaveAttribute(
      'href',
      '/templates',
    )
    expect(within(section).queryByRole('button')).toBeNull()
  })

  it('never skips a heading level', async () => {
    await renderPage()
    const levels = headingLevels()
    expect(levels[0]).toBe(1)
    levels.slice(1).forEach((level, index) => {
      expect(level - (levels[index] ?? level)).toBeLessThanOrEqual(1)
    })
  })

  // axe(documentElement) runs heading-order across the whole page here, but
  // reports page-has-heading-one inapplicable under jest-axe — the role
  // queries above are what pin the h1; browser axe is the page-level proof.
  it('has no axe violations in dark and light themes', async () => {
    await renderPage()
    for (const theme of ['dark', 'light']) {
      document.documentElement.className = theme
      expect(await axe(document.documentElement)).toHaveNoViolations()
    }
  })
})
