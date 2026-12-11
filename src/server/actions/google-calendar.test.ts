import { beforeEach, describe, expect, it, vi } from 'vitest'

const { signIn } = vi.hoisted(() => ({ signIn: vi.fn() }))

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/auth', () => ({
  auth: vi.fn().mockResolvedValue({ user: { id: 'user-1' } }),
  signIn,
}))
vi.mock('@/env', () => ({ env: {} }))
vi.mock('@/db', () => ({ db: {} }))
vi.mock('@/lib/token-crypto', () => ({ decryptToken: vi.fn() }))
vi.mock('@/lib/rate-limit-guard', () => ({ checkRateLimit: vi.fn().mockResolvedValue('ok') }))
vi.mock('@/server/google-import/manage', () => ({ disconnectImport: vi.fn() }))

import { connectGoogleCalendar, connectGoogleCalendarImport } from './google-calendar'

function redirectUsed(): unknown {
  return (signIn.mock.calls[0] as [string, { redirectTo: string }])[1].redirectTo
}

describe('connect redirect target', () => {
  beforeEach(() => signIn.mockReset())

  it.each(['/calendar', '/settings#google-import'])('keeps the same-origin path %s', async (to) => {
    await connectGoogleCalendar(to)
    expect(redirectUsed()).toBe(to)
  })

  it.each(['/\\evil', '/\\\\evil', '//evil', 'https://evil.example', '/\t/evil', '/\n/evil'])(
    'falls back to / for %j',
    async (to) => {
      await connectGoogleCalendar(to)
      expect(redirectUsed()).toBe('/')
      signIn.mockReset()
      await connectGoogleCalendarImport(to)
      expect(redirectUsed()).toBe('/')
    },
  )
})
