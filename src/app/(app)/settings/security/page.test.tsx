import { render, screen, within } from '@testing-library/react'
import { axe } from 'jest-axe'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { openSession } from '@/auth'
import { authenticatorSince } from '@/server/mfa/authenticator'
import { signedInDevices } from '@/server/mfa/devices'
import { listPasskeys } from '@/server/mfa/passkeys'
import { recoveryCodesHeld } from '@/server/mfa/state'
import SecurityPage from './page'

vi.mock('react', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react')>()),
  ViewTransition: ({ children }: { readonly children: React.ReactNode }) => children,
}))
// The real StaggerReveal animates (motion), which happy-dom cancels after the test.
vi.mock('@/lib/ui', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/ui')>()),
  StaggerReveal: ({ children }: { readonly children: React.ReactNode }) => <div>{children}</div>,
}))
vi.mock('@/auth', () => ({ openSession: vi.fn() }))
vi.mock('@/server/login-redirect', () => ({
  redirectToLoginAt: (path: string) => {
    throw new Error(`login from ${path}`)
  },
}))
vi.mock('@/server/viewer-zone', () => ({
  getViewerTimeZone: vi.fn(async () => 'America/New_York'),
}))
vi.mock('@/server/mfa/authenticator', () => ({ authenticatorSince: vi.fn() }))
vi.mock('@/server/mfa/devices', () => ({ signedInDevices: vi.fn() }))
vi.mock('@/server/mfa/passkeys', () => ({ listPasskeys: vi.fn() }))
vi.mock('@/server/mfa/state', () => ({ recoveryCodesHeld: vi.fn() }))
vi.mock('@/server/actions/security', () => ({}))
vi.mock('@/components/security/passkey-list', () => ({
  PasskeyList: (props: object) => <output data-testid="passkeys">{JSON.stringify(props)}</output>,
}))
vi.mock('@/components/security/authenticator-setup', () => ({
  AuthenticatorSetup: (props: object) => <output data-testid="app">{JSON.stringify(props)}</output>,
}))
vi.mock('@/components/security/recovery-codes', () => ({
  RecoveryCodes: (props: object) => <output data-testid="codes">{JSON.stringify(props)}</output>,
}))
vi.mock('@/components/security/device-list', () => ({
  DeviceList: (props: object) => <output data-testid="devices">{JSON.stringify(props)}</output>,
}))

// Late on the 1st in New York, already the 2nd in UTC.
const WHEN = new Date('2026-12-02T03:00:00Z')
const PASSKEY = { id: 'p1', name: 'Chrome on Mac', createdAt: WHEN, lastUsedAt: null }
const propsOf = (id: string): Record<string, unknown> =>
  JSON.parse(screen.getByTestId(id).textContent)

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(openSession).mockResolvedValue({
    session: { id: 's1', user: { id: 'u1' } },
    pending: false,
  } as Awaited<ReturnType<typeof openSession>>)
  vi.mocked(listPasskeys).mockResolvedValue([])
  vi.mocked(authenticatorSince).mockResolvedValue(null)
  vi.mocked(recoveryCodesHeld).mockResolvedValue({ left: 0, saved: true })
  vi.mocked(signedInDevices).mockResolvedValue([])
})

describe('SecurityPage', () => {
  it('shows nothing to someone signed out, or not through their second step', async () => {
    vi.mocked(openSession).mockResolvedValueOnce({
      session: null,
      pending: false,
      mustSetUp: false,
    })
    await expect(SecurityPage()).rejects.toThrow('login from /settings/security')
    vi.mocked(openSession).mockResolvedValueOnce({
      session: { id: 's1', user: { id: 'u1' } },
      pending: true,
    } as Awaited<ReturnType<typeof openSession>>)
    await expect(SecurityPage()).rejects.toThrow('login from /settings/security')
    expect(listPasskeys).not.toHaveBeenCalled()
  })

  it('offers both second steps, and no recovery codes before there is one', async () => {
    const { container } = render(await SecurityPage())
    expect(screen.getByRole('heading', { level: 1, name: 'Security' })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Settings' })).toHaveAttribute(
      'href',
      '/settings#security',
    )
    expect(screen.getByText(/signing in asks for it too/)).toBeInTheDocument()
    expect(screen.getByText(/asked for when you sign in without a passkey\./)).toBeInTheDocument()
    expect(container.textContent).not.toMatch(/Google/)
    expect(propsOf('passkeys')).toMatchObject({ passkeys: [] })
    expect(propsOf('app')).toMatchObject({ detail: null })
    expect(screen.queryByRole('region', { name: 'Recovery codes' })).not.toBeInTheDocument()
    expect(await axe(container)).toHaveNoViolations()
  })

  it('says each date as the viewer has it, and marks the device in hand', async () => {
    vi.mocked(listPasskeys).mockResolvedValue([PASSKEY, { ...PASSKEY, id: 'p2', lastUsedAt: WHEN }])
    vi.mocked(authenticatorSince).mockResolvedValue(WHEN)
    vi.mocked(recoveryCodesHeld).mockResolvedValue({ left: 7, saved: false })
    vi.mocked(signedInDevices).mockResolvedValue([
      { id: 's1', label: 'Chrome on Mac', signedInAt: WHEN, passedAt: WHEN },
      { id: 's2', label: null, signedInAt: WHEN, passedAt: null },
    ])
    render(await SecurityPage())
    expect(propsOf('passkeys')['passkeys']).toEqual([
      { id: 'p1', name: 'Chrome on Mac', detail: 'Added Dec 1, 2026 · Not used yet' },
      { id: 'p2', name: 'Chrome on Mac', detail: 'Added Dec 1, 2026 · Last used Dec 1, 2026' },
    ])
    expect(propsOf('app')['detail']).toBe('Set up Dec 1, 2026')
    const codes = screen.getByRole('region', { name: 'Recovery codes' })
    expect(within(codes).getByTestId('codes')).toHaveTextContent('{"left":7,"saved":false}')
    expect(propsOf('devices')['devices']).toEqual([
      { id: 's1', name: 'Chrome on Mac', detail: 'Signed in Dec 1, 2026', current: true },
      {
        id: 's2',
        name: 'Unknown device',
        detail: 'Signed in Dec 1, 2026 · Waiting for its second step',
        current: false,
      },
    ])
  })

  it('marks no device as waiting when there is no second step to wait for', async () => {
    vi.mocked(signedInDevices).mockResolvedValue([
      { id: 's1', label: 'Chrome on Mac', signedInAt: WHEN, passedAt: null },
    ])
    render(await SecurityPage())
    expect(propsOf('devices')['devices']).toMatchObject([{ detail: 'Signed in Dec 1, 2026' }])
  })

  it('suggests an app beside a lone passkey, and stops once there is more', async () => {
    const lone = /Add an app too, in case you lose it/
    vi.mocked(listPasskeys).mockResolvedValue([PASSKEY])
    const { unmount } = render(await SecurityPage())
    expect(screen.getByText(lone)).toBeInTheDocument()
    expect(screen.queryByText(/asks for it too/)).not.toBeInTheDocument()
    unmount()
    vi.mocked(authenticatorSince).mockResolvedValue(WHEN)
    render(await SecurityPage())
    expect(screen.queryByText(lone)).not.toBeInTheDocument()
  })

  it('warns that the last second step takes the recovery codes with it', async () => {
    vi.mocked(listPasskeys).mockResolvedValue([PASSKEY])
    const { unmount } = render(await SecurityPage())
    expect(propsOf('passkeys')['removal']).toMatch(/only second step.*recovery codes stop working/)
    expect(propsOf('passkeys')['removal']).not.toMatch(/Google/)
    unmount()
    vi.mocked(authenticatorSince).mockResolvedValue(WHEN)
    render(await SecurityPage())
    expect(propsOf('passkeys')['removal']).toMatch(/^You can no longer sign in with it\./)
    expect(propsOf('app')['removal']).toMatch(/Devices signed in now stay signed in\./)
  })
})
