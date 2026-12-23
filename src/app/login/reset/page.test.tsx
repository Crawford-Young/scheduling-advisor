import { render, screen } from '@testing-library/react'
import type { ComponentProps } from 'react'
import { axe } from 'jest-axe'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { openSession } from '@/auth'
import type { ResetStep } from '@/components/login/reset-step'
import { openResetOf, resetNeedsGoogle } from '@/server/mfa/reset'
import { canReset } from '@/server/mfa/reset-notices'
import ResetPage, { metadata } from './page'

vi.mock('@/auth', () => ({ openSession: vi.fn() }))
vi.mock('next/navigation', () => ({
  redirect: (url: string) => {
    throw new Error(`redirect ${url}`)
  },
}))
vi.mock('@/components/login/reset-step', () => ({
  ResetStep: ({ ready, title, intro }: ComponentProps<typeof ResetStep>) => (
    <main>
      <h1>{title}</h1>
      <p>{intro}</p>
      <output>{`ready ${ready}`}</output>
    </main>
  ),
}))
vi.mock('@/server/mfa/reset', () => ({
  RESET_FINISH_DAYS: 7,
  RESET_WAIT_HOURS: 72,
  isReady: ({ readyAt }: { readonly readyAt: Date }) => readyAt <= new Date(),
  openResetOf: vi.fn(),
  resetNeedsGoogle: vi.fn(),
}))
vi.mock('@/server/mfa/reset-emails', () => ({
  when: (at: Date, zone: string) => `${at.toISOString()} in ${zone}`,
  whenFrom: (at: Date, zone: string) => `${at.toISOString()} in ${zone}`,
}))
vi.mock('@/server/mfa/reset-notices', () => ({
  addresseeOf: async () => ({ email: 'ada@example.com', timeZone: 'Europe/Paris' }),
  canReset: vi.fn(),
}))

type Read = Awaited<ReturnType<typeof openSession>>
const OWING = { session: { id: 's1', user: { id: 'u1' } }, pending: true, mustSetUp: false } as Read
const reset = (readyAt: string): NonNullable<Awaited<ReturnType<typeof openResetOf>>> => ({
  id: 'r1',
  readyAt: new Date(readyAt),
  lapsesAt: new Date('2199-01-08T00:00:00Z'),
  deviceCancelAllowed: true,
})

beforeEach(() => {
  vi.mocked(openSession).mockResolvedValue(OWING)
  vi.mocked(canReset).mockReturnValue(true)
  vi.mocked(resetNeedsGoogle).mockResolvedValue(false)
  vi.mocked(openResetOf).mockResolvedValue(null)
})

describe('ResetPage', () => {
  it.each([
    ['nobody', { ...OWING, session: null, pending: false }, '/login'],
    ['someone who has to set a new one up', { ...OWING, mustSetUp: true }, '/login/setup'],
    ['someone who owes nothing', { ...OWING, pending: false }, '/'],
  ])('sends %s elsewhere', async (_who, read, to) => {
    vi.mocked(openSession).mockResolvedValue(read as Read)
    await expect(ResetPage()).rejects.toThrow(new Error(`redirect ${to}`))
  })

  it('goes back to the second step when no reset can run', async () => {
    vi.mocked(canReset).mockReturnValue(false)
    await expect(ResetPage()).rejects.toThrow(new Error('redirect /login/verify'))
  })

  it('goes back there when Google has to vouch for them first', async () => {
    vi.mocked(resetNeedsGoogle).mockResolvedValue(true)
    await expect(ResetPage()).rejects.toThrow(new Error('redirect /login/verify'))
    expect(resetNeedsGoogle).toHaveBeenCalledWith(OWING.session)
  })

  it('says what a reset does before it starts', async () => {
    const { container } = render(await ResetPage())
    expect(screen.getByRole('heading', { name: 'Reset your second step' })).toBeInTheDocument()
    expect(screen.getByText(/ada@example\.com.*72-hour wait.*disconnects your/)).toBeInTheDocument()
    expect(screen.getByRole('status')).toHaveTextContent('ready false')
    expect(await axe(container)).toHaveNoViolations()
  })

  it('says when to come back while it waits, and offers no code', async () => {
    vi.mocked(openResetOf).mockResolvedValue(reset('2199-01-01T00:00:00Z'))
    const { container } = render(await ResetPage())
    expect(screen.getByText(/2199-01-01T00:00:00.000Z in Europe\/Paris/)).toBeInTheDocument()
    expect(screen.getByText(/Sign in and choose "Finish your reset"/)).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Go back' })).toHaveAttribute('href', '/login/verify')
    expect(screen.getByText(/sign in with them, and the reset is cancelled\./)).toBeInTheDocument()
    expect(screen.queryByRole('status')).not.toBeInTheDocument()
    expect(await axe(container)).toHaveNoViolations()
  })

  it('finishes it once the wait is over', async () => {
    vi.mocked(openResetOf).mockResolvedValue(reset('2020-01-01T00:00:00Z'))
    render(await ResetPage())
    expect(screen.getByRole('heading', { name: 'Finish your reset' })).toBeInTheDocument()
    expect(screen.getByText(/Finish by 2199-01-08/)).toBeInTheDocument()
    expect(screen.getByRole('status')).toHaveTextContent('ready true')
  })

  it('stays out of search results', () => {
    expect(metadata.robots).toEqual({ index: false, follow: false })
  })
})
