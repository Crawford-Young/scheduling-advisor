// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  env: { TOKEN_ENC_KEY: Buffer.alloc(32, 7).toString('base64') },
  credentials: vi.fn(),
  getConnection: vi.fn(),
  markRefreshRefused: vi.fn(),
  refreshTokens: vi.fn(),
  saveRotatedTokens: vi.fn(),
}))
vi.mock('@/env', () => ({ env: mocks.env }))
vi.mock('./config', () => ({ outlookCredentials: mocks.credentials }))
vi.mock('./oauth', () => ({ refreshTokens: mocks.refreshTokens }))
vi.mock('@/server/connections/store', () => ({
  getConnection: mocks.getConnection,
  markRefreshRefused: mocks.markRefreshRefused,
  saveRotatedTokens: mocks.saveRotatedTokens,
}))

import { OutlookError } from '@/lib/outlook-error'
import { TokenDecryptError, encryptToken } from '@/lib/token-crypto'
import { CalendarNotConnectedError } from '@/server/services/errors'
import { outlookAccess } from './access'

const CREDENTIALS = { clientId: 'client', clientSecret: 'secret' }
const NOW = new Date('2027-01-04T12:00:00Z')
const LATER = new Date('2027-01-04T13:00:00Z')
const CONNECTED = new Date('2027-01-04T10:00:00.123Z')
const KEY = mocks.env.TOKEN_ENC_KEY
const clock = (): Date => NOW

/** A stored connection: `live` until 13:00 unless told otherwise. */
function row(over: Readonly<Record<string, unknown>> = {}) {
  return {
    id: 'connection-1',
    providerAccountId: 'account-1',
    status: 'active',
    accessToken: encryptToken('live'),
    refreshToken: encryptToken('refresh'),
    expiresAt: LATER,
    updatedAt: CONNECTED,
    ...over,
  }
}
const spent = (over = {}) => row({ expiresAt: new Date('2027-01-04T12:00:30Z'), ...over })
const tokens = { accessToken: 'new', refreshToken: 'refresh 2', expiresAt: LATER }

/** The row as the store is told it was read. */
const readOf = (stored: { readonly refreshToken: string }): Readonly<Record<string, unknown>> => ({
  id: 'connection-1',
  userId: 'user-1',
  providerAccountId: 'account-1',
  refreshToken: stored.refreshToken,
  updatedAt: CONNECTED,
})

beforeEach(() => {
  vi.resetAllMocks()
  mocks.env.TOKEN_ENC_KEY = KEY
  mocks.credentials.mockReturnValue(CREDENTIALS)
  mocks.getConnection.mockResolvedValue(row())
  mocks.refreshTokens.mockResolvedValue({ kind: 'refreshed', tokens })
  mocks.saveRotatedTokens.mockResolvedValue(true)
})

describe('outlookAccess', () => {
  it('reads nothing until it is asked', () => {
    outlookAccess('user-1', clock)
    expect(mocks.getConnection).not.toHaveBeenCalled()
  })

  it('answers the stored token while it is good, reading it once', async () => {
    const access = outlookAccess('user-1', clock)
    expect(await access()).toBe('live')
    expect(await access()).toBe('live')
    expect(mocks.getConnection).toHaveBeenCalledExactlyOnceWith('user-1', 'outlook')
    expect(mocks.refreshTokens).not.toHaveBeenCalled()
  })

  it('reads again when the token it answered has run out', async () => {
    let now = NOW
    const access = outlookAccess('user-1', () => now)
    await access()
    now = LATER
    expect(await access()).toBe('new')
  })

  it('goes by the real time when it is given no clock', async () => {
    vi.useFakeTimers({ now: NOW, toFake: ['Date'] })
    try {
      const access = outlookAccess('user-1')
      expect(await access()).toBe('live')
      vi.setSystemTime(LATER)
      expect(await access()).toBe('new')
    } finally {
      vi.useRealTimers()
    }
  })

  it.each([
    ['is about to expire', spent()],
    ['has no expiry', row({ expiresAt: null })],
    ['is missing', row({ accessToken: null })],
  ])('refreshes one that %s, and saves both tokens', async (_case, stored) => {
    mocks.getConnection.mockResolvedValue(stored)
    expect(await outlookAccess('user-1', clock)()).toBe('new')
    expect(mocks.refreshTokens).toHaveBeenCalledExactlyOnceWith({
      credentials: CREDENTIALS,
      refreshToken: 'refresh',
      now: NOW,
    })
    expect(mocks.saveRotatedTokens).toHaveBeenCalledExactlyOnceWith(readOf(stored), tokens)
  })

  it('takes the tokens another run saved first', async () => {
    mocks.getConnection
      .mockResolvedValueOnce(spent())
      .mockResolvedValueOnce(row({ accessToken: encryptToken('theirs') }))
    mocks.saveRotatedTokens.mockResolvedValue(false)
    expect(await outlookAccess('user-1', clock)()).toBe('theirs')
  })

  it('takes the tokens another run saved when Microsoft refuses the one it spent', async () => {
    mocks.getConnection
      .mockResolvedValueOnce(spent())
      .mockResolvedValueOnce(row({ accessToken: encryptToken('theirs') }))
    mocks.refreshTokens.mockResolvedValue({ kind: 'reconnect' })
    expect(await outlookAccess('user-1', clock)()).toBe('theirs')
  })

  it('uses nothing it refreshed for a person who disconnected meanwhile', async () => {
    mocks.getConnection.mockResolvedValueOnce(spent()).mockResolvedValueOnce(null)
    mocks.saveRotatedTokens.mockResolvedValue(false)
    await expect(outlookAccess('user-1', clock)()).rejects.toThrow(CalendarNotConnectedError)
  })

  it('asks for a reconnect when the grant is gone', async () => {
    const stored = spent()
    mocks.getConnection
      .mockResolvedValueOnce(stored)
      .mockResolvedValueOnce(row({ status: 'reconnect_needed', refreshToken: null }))
    mocks.refreshTokens.mockResolvedValue({ kind: 'reconnect' })
    await expect(outlookAccess('user-1', clock)()).rejects.toThrow(CalendarNotConnectedError)
    expect(mocks.markRefreshRefused).toHaveBeenCalledExactlyOnceWith(readOf(stored))
  })

  it('gives up, as a fault that can pass, when it loses every race', async () => {
    mocks.getConnection.mockImplementation(() => Promise.resolve(spent()))
    mocks.saveRotatedTokens.mockResolvedValue(false)
    await expect(outlookAccess('user-1', clock)()).rejects.toThrow(OutlookError)
    expect(mocks.refreshTokens).toHaveBeenCalledTimes(2)
  })

  it('leaves the connection alone when Microsoft fails', async () => {
    mocks.getConnection.mockResolvedValue(spent())
    mocks.refreshTokens.mockRejectedValue(new OutlookError('token', 'timeout'))
    await expect(outlookAccess('user-1', clock)()).rejects.toThrow(OutlookError)
    expect(mocks.markRefreshRefused).not.toHaveBeenCalled()
  })

  it.each([
    ['nothing is connected', null],
    ['the connection stopped working', row({ status: 'reconnect_needed', refreshToken: null })],
  ])('refuses when %s', async (_case, stored) => {
    mocks.getConnection.mockResolvedValue(stored)
    await expect(outlookAccess('user-1', clock)()).rejects.toThrow(CalendarNotConnectedError)
  })

  it('refuses, reading nothing, while Outlook is off', async () => {
    mocks.credentials.mockReturnValue(null)
    await expect(outlookAccess('user-1', clock)()).rejects.toThrow(CalendarNotConnectedError)
    expect(mocks.getConnection).not.toHaveBeenCalled()
  })

  // The store answers a token no key opens as one that needs a reconnect, and
  // writes nothing: it may be readable again on the next read.
  it('writes nothing when a stored token cannot be read', async () => {
    mocks.getConnection.mockResolvedValue(row({ refreshToken: 'v1:garbage' }))
    await expect(outlookAccess('user-1', clock)()).rejects.toThrow(TokenDecryptError)
    expect(mocks.refreshTokens).not.toHaveBeenCalled()
    expect(mocks.markRefreshRefused).not.toHaveBeenCalled()
    expect(mocks.saveRotatedTokens).not.toHaveBeenCalled()
  })

  it('surfaces a misconfigured key without touching the connection', async () => {
    mocks.getConnection.mockResolvedValue(row())
    mocks.env.TOKEN_ENC_KEY = 'short'
    await expect(outlookAccess('user-1', clock)()).rejects.not.toThrow(CalendarNotConnectedError)
    expect(mocks.markRefreshRefused).not.toHaveBeenCalled()
  })
})
