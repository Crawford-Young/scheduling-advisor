import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SharingSetupGate } from './sharing-setup-gate'
import { getCalendarPrefs } from '@/server/queries/calendar-prefs'

// cybond-specs#8: the `(app)` layout's one-time sharing step mounts only while
// the session user's `sharingSetupAt` is null (server truth). The dialog is
// replaced by a marker: this pins the gate, the dialog has its own tests.

vi.mock('@/server/queries/calendar-prefs', () => ({ getCalendarPrefs: vi.fn() }))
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

  it('mounts nothing once the step was answered', async () => {
    await renderGate({ sharingSetupAt: new Date('2026-11-01T10:00:00Z') } as Prefs)
    expect(screen.queryByTestId('sharing-setup-dialog')).not.toBeInTheDocument()
    expect(getCalendarPrefs).toHaveBeenCalledTimes(1)
  })
})
