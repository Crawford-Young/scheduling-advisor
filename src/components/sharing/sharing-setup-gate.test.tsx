import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SharingSetupGate } from './sharing-setup-gate'
import { getCalendarPrefs } from '@/server/queries/calendar-prefs'
import { getPendingFirstRun } from '@/server/queries/first-run'

// cybond-specs#8: the `(app)` layout's one-time sharing step mounts only while
// the session user's `sharingSetupAt` is null (server truth). The dialog is
// replaced by a marker: this pins the gate, the dialog has its own tests.

vi.mock('@/server/queries/calendar-prefs', () => ({ getCalendarPrefs: vi.fn() }))
vi.mock('@/server/queries/first-run', () => ({
  getPendingFirstRun: vi.fn().mockResolvedValue(null),
}))
vi.mock('./sharing-setup-dialog', () => ({
  SharingSetupDialog: () => <div data-testid="sharing-setup-dialog" />,
}))

type Prefs = Awaited<ReturnType<typeof getCalendarPrefs>>

async function renderGate(prefs: Prefs): Promise<void> {
  vi.mocked(getCalendarPrefs).mockResolvedValueOnce(prefs)
  render(<>{await SharingSetupGate()}</>)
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
    vi.mocked(getPendingFirstRun).mockResolvedValueOnce({
      name: 'Maya',
      username: 'maya_4821',
      image: null,
      bio: null,
      canRename: true,
    })
    await renderGate(null)
    expect(screen.queryByTestId('sharing-setup-dialog')).not.toBeInTheDocument()
  })

  it('mounts nothing once the step was answered', async () => {
    await renderGate({ sharingSetupAt: new Date('2026-11-01T10:00:00Z') } as Prefs)
    expect(screen.queryByTestId('sharing-setup-dialog')).not.toBeInTheDocument()
  })

  // #682: both reads call auth() (request headers), so they must start before
  // the gate's first await, or a later one can land after the page's after().
  it('starts both reads before either resolves', async () => {
    let resolvePrefs: (value: Prefs) => void = () => undefined
    let resolveFirstRun: (value: null) => void = () => undefined
    vi.mocked(getCalendarPrefs).mockReturnValueOnce(
      new Promise<Prefs>((resolve) => {
        resolvePrefs = resolve
      }),
    )
    vi.mocked(getPendingFirstRun).mockReturnValueOnce(
      new Promise<null>((resolve) => {
        resolveFirstRun = resolve
      }),
    )
    const pending = SharingSetupGate()
    expect(getCalendarPrefs).toHaveBeenCalledTimes(1)
    expect(getPendingFirstRun).toHaveBeenCalledTimes(1)
    resolvePrefs({ sharingSetupAt: null } as Prefs)
    resolveFirstRun(null)
    render(<>{await pending}</>)
    expect(screen.getByTestId('sharing-setup-dialog')).toBeInTheDocument()
  })
})
