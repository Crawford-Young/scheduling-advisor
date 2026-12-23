import { beforeEach, describe, expect, it, vi } from 'vitest'

// The Outlook connect and disconnect 'use server' actions (cybond-specs#62):
// identity comes only from auth(), and both are rate-limited and fail OPEN.

const mockEnv = vi.hoisted(() => ({
  AUTH_SECRET: 'a-test-secret-of-at-least-32-characters',
  NEXT_PUBLIC_APP_URL: 'https://app.example.test',
}))
vi.mock('@/env', () => ({ env: mockEnv }))
const mocks = vi.hoisted(() => ({
  auth: vi.fn(),
  limit: vi.fn(),
  disconnectLimit: vi.fn(),
  credentials: vi.fn(),
  deleteConnection: vi.fn(),
  setCookie: vi.fn(),
  redirect: vi.fn(),
  disconnectImport: vi.fn(),
}))
vi.mock('@/auth', () => ({ auth: mocks.auth }))
vi.mock('@/lib/redis', () => ({
  ratelimit: { limit: mocks.limit },
  outlookDisconnectRatelimit: { limit: mocks.disconnectLimit },
}))
vi.mock('@/server/outlook/config', async (importOriginal) => ({
  ...(await importOriginal<typeof Config>()),
  outlookCredentials: mocks.credentials,
}))
vi.mock('@/server/connections/store', () => ({ deleteOutlookConnection: mocks.deleteConnection }))
vi.mock('next/headers', () => ({ cookies: () => Promise.resolve({ set: mocks.setCookie }) }))
vi.mock('next/navigation', () => ({ redirect: mocks.redirect }))
vi.mock('@/server/google-import/manage', () => ({ disconnectImport: mocks.disconnectImport }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))

import { revalidatePath } from 'next/cache'
import {
  connectOutlookCalendar,
  disconnectOutlookCalendar,
} from '@/server/actions/outlook-calendar'
import {
  CONNECT_COOKIE_OPTIONS,
  connectCookieName,
  connectKey,
  openConnect,
  type ConnectTicket,
} from '@/server/connections/connect-cookie'
import type * as Config from '@/server/outlook/config'

function writtenTicket(state: string | null): ConnectTicket | null {
  return openConnect(mocks.setCookie.mock.lastCall![1] as string, {
    provider: 'outlook',
    key: connectKey(mockEnv.AUTH_SECRET, 'outlook'),
    nowSeconds: Math.floor(Date.now() / 1000),
    userId: 'u1',
    state,
  })
}
const redirectedTo = (): URL => new URL(mocks.redirect.mock.lastCall![0] as string)

beforeEach(() => {
  vi.clearAllMocks()
  mocks.auth.mockResolvedValue({ user: { id: 'u1' } })
  mocks.limit.mockResolvedValue({ success: true })
  mocks.disconnectLimit.mockResolvedValue({ success: true })
  mocks.credentials.mockReturnValue({ clientId: 'client', clientSecret: 'secret' })
  mocks.deleteConnection.mockResolvedValue(undefined)
  mocks.disconnectImport.mockResolvedValue(undefined)
  mocks.redirect.mockImplementation(() => {
    throw new Error('NEXT_REDIRECT')
  })
})

describe('connectOutlookCalendar', () => {
  it('writes the signed cookie and goes to Microsoft’s consent', async () => {
    await expect(connectOutlookCalendar('/settings#integrations')).rejects.toThrow('NEXT_REDIRECT')
    const url = redirectedTo()
    expect(url.origin).toBe('https://login.microsoftonline.com')
    expect(url.searchParams.get('client_id')).toBe('client')
    expect(url.searchParams.get('redirect_uri')).toBe(
      'https://app.example.test/api/connect/outlook/callback',
    )
    expect(mocks.setCookie).toHaveBeenCalledExactlyOnceWith(
      connectCookieName('outlook'),
      expect.any(String),
      CONNECT_COOKIE_OPTIONS,
    )
    const ticket = writtenTicket(url.searchParams.get('state'))
    expect(ticket).toMatchObject({ userId: 'u1', returnTo: '/settings#integrations' })
    expect(url.href).not.toContain(ticket!.verifier)
    expect(url.href).not.toContain('secret')
  })

  it.each(['https://evil.example', '//evil.example', '/\\evil'])(
    'comes back to / rather than %s',
    async (target) => {
      await expect(connectOutlookCalendar(target)).rejects.toThrow('NEXT_REDIRECT')
      expect(writtenTicket(redirectedTo().searchParams.get('state'))?.returnTo).toBe('/')
    },
  )

  it.each([42, undefined, `/${'a'.repeat(1024)}`])('refuses input %j', async (input) => {
    await expect(connectOutlookCalendar(input)).rejects.toThrow('Invalid input')
    expect(mocks.setCookie).not.toHaveBeenCalled()
  })

  it('checks auth before the input', async () => {
    mocks.auth.mockResolvedValueOnce(null)
    await expect(connectOutlookCalendar(42)).rejects.toThrow('Unauthorized')
  })

  it('rate limits', async () => {
    mocks.limit.mockResolvedValueOnce({ success: false })
    await expect(connectOutlookCalendar('/settings')).rejects.toThrow('Too many requests')
    expect(mocks.redirect).not.toHaveBeenCalled()
  })

  it('sends nobody anywhere while Outlook is off', async () => {
    mocks.credentials.mockReturnValue(null)
    await expect(connectOutlookCalendar('/settings')).rejects.toThrow('Outlook is not available')
    expect(mocks.setCookie).not.toHaveBeenCalled()
    expect(mocks.redirect).not.toHaveBeenCalled()
  })
})

describe('disconnectOutlookCalendar', () => {
  it('forgets the connection first, then keeps the imported Outlook rows by default', async () => {
    await disconnectOutlookCalendar()
    expect(mocks.deleteConnection).toHaveBeenCalledExactlyOnceWith('u1')
    expect(mocks.disconnectImport).toHaveBeenCalledExactlyOnceWith(
      'u1',
      'keep',
      expect.any(Date),
      'outlook',
    )
    expect(mocks.deleteConnection.mock.invocationCallOrder[0]!).toBeLessThan(
      mocks.disconnectImport.mock.invocationCallOrder[0]!,
    )
    expect(revalidatePath).toHaveBeenCalledWith('/', 'layout')
  })

  it.each(['keep', 'remove'] as const)('passes the %s answer to the import', async (imported) => {
    await disconnectOutlookCalendar({ imported })
    expect(mocks.disconnectImport).toHaveBeenCalledWith('u1', imported, expect.any(Date), 'outlook')
  })

  it('works while Outlook is off', async () => {
    mocks.credentials.mockReturnValue(null)
    await disconnectOutlookCalendar()
    expect(mocks.deleteConnection).toHaveBeenCalledOnce()
  })

  it.each([
    ['an unknown answer', { imported: 'all' }],
    ['an extra key such as a user id', { imported: 'remove', userId: 'u2' }],
    ['a bare string', 'remove'],
  ])('refuses %s before clearing anything', async (_label, input) => {
    await expect(disconnectOutlookCalendar(input)).rejects.toThrow('Invalid input')
    expect(mocks.deleteConnection).not.toHaveBeenCalled()
    expect(mocks.disconnectImport).not.toHaveBeenCalled()
  })

  it('rejects unauthenticated', async () => {
    mocks.auth.mockResolvedValueOnce(null)
    await expect(disconnectOutlookCalendar()).rejects.toThrow('Unauthorized')
    expect(mocks.deleteConnection).not.toHaveBeenCalled()
  })

  it('spends its own limiter, never the shared one', async () => {
    mocks.limit.mockResolvedValue({ success: false })
    await disconnectOutlookCalendar()
    expect(mocks.disconnectLimit).toHaveBeenCalledExactlyOnceWith('u1')
    expect(mocks.limit).not.toHaveBeenCalled()

    mocks.disconnectLimit.mockResolvedValueOnce({ success: false })
    await expect(disconnectOutlookCalendar()).rejects.toThrow('Too many requests')
    expect(mocks.deleteConnection).toHaveBeenCalledOnce()
  })

  it('fails OPEN when its limiter is unreachable', async () => {
    mocks.disconnectLimit.mockRejectedValueOnce(new Error('upstash down'))
    const reported = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    await disconnectOutlookCalendar()
    expect(mocks.deleteConnection).toHaveBeenCalledOnce()
    reported.mockRestore()
  })
})
