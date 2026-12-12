import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SharingSetupGate } from './sharing-setup-gate'
import { auth } from '@/auth'
import { getCalendarPrefsForUser } from '@/server/queries/calendar-prefs'
import { getPendingFirstRunForUser } from '@/server/queries/first-run'

// cybond-specs#8: the `(app)` layout's one-time sharing step mounts only while
// the session user's `sharingSetupAt` is null (server truth). The dialog is
// replaced by a marker: this pins the gate, the dialog has its own tests.

vi.mock('@/auth', () => ({ auth: vi.fn() }))
vi.mock('@/server/queries/calendar-prefs', () => ({ getCalendarPrefsForUser: vi.fn() }))
vi.mock('@/server/queries/first-run', () => ({
  getPendingFirstRunForUser: vi.fn().mockResolvedValue(null),
}))
vi.mock('./sharing-setup-dialog', () => ({
  SharingSetupDialog: () => <div data-testid="sharing-setup-dialog" />,
}))

type Prefs = Awaited<ReturnType<typeof getCalendarPrefsForUser>>

const USER_ID = 'user-1'

async function renderGate(prefs: Prefs): Promise<void> {
  vi.mocked(getCalendarPrefsForUser).mockResolvedValueOnce(prefs)
  render(<>{await SharingSetupGate({ userId: USER_ID })}</>)
}

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

describe('SharingSetupGate', () => {
  it('mounts the step when the user has no prefs row yet', async () => {
    await renderGate(null)
    expect(screen.getByTestId('sharing-setup-dialog')).toBeInTheDocument()
  })

  it('mounts the step while sharingSetupAt is null', async () => {
    await renderGate({ sharingSetupAt: null } as Prefs)
    expect(screen.getByTestId('sharing-setup-dialog')).toBeInTheDocument()
  })

  // cybond-specs#16: the sharing step waits until the first run is finished
  // or skipped, so the two never stack.
  it('mounts nothing while a first run is still pending', async () => {
    vi.mocked(getPendingFirstRunForUser).mockResolvedValueOnce({
      name: 'Maya',
      username: 'maya_4821',
      image: null,
      bio: null,
      canRename: true,
    })
    await renderGate(null)
    expect(screen.queryByTestId('sharing-setup-dialog')).not.toBeInTheDocument()
  })

  it('mounts nothing once the step was answered, without reading the first run', async () => {
    await renderGate({ sharingSetupAt: new Date('2026-11-01T10:00:00Z') } as Prefs)
    expect(screen.queryByTestId('sharing-setup-dialog')).not.toBeInTheDocument()
    expect(getCalendarPrefsForUser).toHaveBeenCalledTimes(1)
    expect(getPendingFirstRunForUser).not.toHaveBeenCalled()
  })

  // #682: a request read after an await can land after the page's after()
  // closed the shared request store, so the gate takes identity from its prop.
  it('makes no request reads and uses the passed user id', async () => {
    await renderGate(null)
    expect(auth).not.toHaveBeenCalled()
    expect(getCalendarPrefsForUser).toHaveBeenCalledWith(USER_ID)
    expect(getPendingFirstRunForUser).toHaveBeenCalledWith(USER_ID)
  })
})
