// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/env', () => ({ env: { TOKEN_ENC_KEY: Buffer.alloc(32, 7).toString('base64') } }))
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn() } }))
const store = vi.hoisted(() => ({
  isGoogleAccountHeld: vi.fn(),
  isGoogleCalendarInUse: vi.fn(),
  markGoogleAccountEnded: vi.fn(),
}))
vi.mock('./store', () => store)
const lockGoogleAccount = vi.hoisted(() => vi.fn())
vi.mock('./google-account-lock', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./google-account-lock')>()),
  lockGoogleAccount,
}))

import { logger } from '@/lib/logger'
import { encryptToken } from '@/lib/token-crypto'
import { endStoredGrant, returnGrant } from './google-revoke'
import type { GrantToken, RevocableGrant } from './store'

// Google's tokens hold characters a form body has to escape.
const TOKEN = '1//refresh+token/plain='
const send = vi.fn()
const grantOf = (...tokens: GrantToken[]): RevocableGrant => ({
  providerAccountId: 'google-1',
  tokens,
})
const refused = grantOf({ token: TOKEN })
const forgotten = grantOf({ token: encryptToken(TOKEN) })
const UNREADABLE = { token: 'v1:AAAA:AAAA:AAAA' }
/** What Google says of a token it does not know, or no longer does. */
const gone = () => Response.json({ error: 'invalid_token' }, { status: 400 })
const { isGoogleAccountHeld, isGoogleCalendarInUse, markGoogleAccountEnded } = store
const release = vi.fn()
const logged = (): string => JSON.stringify(vi.mocked(logger.error).mock.calls)

beforeEach(() => {
  vi.resetAllMocks()
  vi.stubGlobal('fetch', send)
  send.mockResolvedValue({ ok: true, status: 200 })
  isGoogleAccountHeld.mockResolvedValue(false)
  isGoogleCalendarInUse.mockResolvedValue(false)
  lockGoogleAccount.mockResolvedValue({ status: 'held', release })
})

/** The one request sent, in either shape fetch takes it, its body as the form Google reads. */
async function sent(): Promise<{
  url: string
  method: string
  contentType: string | null
  form: string[][]
}> {
  expect(send).toHaveBeenCalledOnce()
  const [input, init] = send.mock.lastCall! as [string | Request, RequestInit?]
  const request = new Request(input, init)
  return {
    url: request.url,
    method: request.method,
    contentType: request.headers.get('content-type'),
    form: [...new URLSearchParams(await request.text())],
  }
}

describe('endStoredGrant', () => {
  it('sends the token in the POST body, never the address, and frees the account', async () => {
    expect(await endStoredGrant('user-1', forgotten)).toBe('ended')
    expect(await sent()).toEqual({
      url: 'https://oauth2.googleapis.com/revoke',
      method: 'POST',
      contentType: 'application/x-www-form-urlencoded',
      form: [['token', TOKEN]],
    })
    expect(release).toHaveBeenCalledOnce()
  })

  it('looks at who uses the account, ends the grant and marks the rest, all under the lock', async () => {
    const steps: string[] = []
    const step = (name: string, answer?: unknown) => async () => {
      steps.push(name)
      return answer
    }
    lockGoogleAccount.mockImplementation(step('lock', { status: 'held', release }))
    isGoogleCalendarInUse.mockImplementation(step('look', false))
    send.mockImplementation(step('revoke', { ok: true, status: 200 }))
    markGoogleAccountEnded.mockImplementation(step('mark'))
    release.mockImplementation(step('release'))
    await endStoredGrant('user-1', forgotten)
    expect(steps).toEqual(['lock', 'look', 'revoke', 'mark', 'release'])
    for (const call of [lockGoogleAccount, isGoogleCalendarInUse, markGoogleAccountEnded]) {
      expect(call).toHaveBeenCalledExactlyOnceWith('google-1')
    }
  })

  it('leaves a grant someone else uses', async () => {
    isGoogleCalendarInUse.mockResolvedValue(true)
    expect(await endStoredGrant('user-1', forgotten)).toBe('in-use')
    expect(send).not.toHaveBeenCalled()
    expect(release).toHaveBeenCalledOnce()
  })

  describe.each(['busy', 'unavailable'])('when the lock is %s', (status) => {
    beforeEach(() => {
      lockGoogleAccount.mockResolvedValue({ status })
    })

    it('leaves it', async () => {
      expect(await endStoredGrant('user-1', forgotten)).toBe('left')
      expect(send).not.toHaveBeenCalled()
    })

    // Removing it by hand would stop their calendar just as a revoke does.
    it('still tells one that is in use apart', async () => {
      isGoogleCalendarInUse.mockResolvedValue(true)
      expect(await endStoredGrant('user-1', forgotten)).toBe('in-use')
      expect(send).not.toHaveBeenCalled()
    })
  })

  it.each([
    ['sends a revoke while enough of the lock is left', 20_000, 'ended', 1],
    ['sends none once the lock could lapse before it is over', 20_001, 'left', 0],
  ])('%s', async (_case, spentMs, end, revokes) => {
    vi.useFakeTimers()
    isGoogleCalendarInUse.mockImplementation(async () => {
      vi.setSystemTime(Date.now() + spentMs)
      return false
    })
    expect(await endStoredGrant('user-1', forgotten)).toBe(end)
    expect(send).toHaveBeenCalledTimes(revokes)
    expect(release).toHaveBeenCalledOnce()
    vi.useRealTimers()
  })

  it('leaves it, logged without a token, when who uses the account cannot be read', async () => {
    isGoogleCalendarInUse.mockRejectedValue(new Error('down'))
    expect(await endStoredGrant('user-1', forgotten)).toBe('left')
    expect(send).not.toHaveBeenCalled()
    expect(logger.error).toHaveBeenCalledOnce()
    expect(release).toHaveBeenCalledOnce()
  })

  it('leaves one whose token cannot be read', async () => {
    expect(await endStoredGrant('user-1', grantOf(UNREADABLE))).toBe('left')
    expect(send).not.toHaveBeenCalled()
    expect(logger.error).toHaveBeenCalledExactlyOnceWith(
      { event: 'google_revoke_failed', userId: 'user-1', errorName: 'TokenDecryptError' },
      'Google token not revoked',
    )
  })

  it.each([
    ['does not answer', () => send.mockRejectedValue(new DOMException('Late', 'TimeoutError'))],
    ['fails', () => send.mockResolvedValue({ ok: false, status: 503 })],
  ])('keeps the lock when Google %s: the grant may still end', async (_case, fail) => {
    fail()
    expect(await endStoredGrant('user-1', forgotten)).toBe('left')
    expect(markGoogleAccountEnded).toHaveBeenCalledExactlyOnceWith('google-1')
    expect(release).not.toHaveBeenCalled()
    expect(logger.error).toHaveBeenCalledOnce()
    expect(logged()).not.toContain(TOKEN)
  })

  it('gives Google ten seconds, then says one may be left', async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout')
    timeout.mockReturnValue(AbortSignal.abort(new DOMException('Late', 'TimeoutError')))
    send.mockImplementation(async (_url, init: RequestInit) => init.signal!.throwIfAborted())
    expect(await endStoredGrant('user-1', forgotten)).toBe('left')
    expect(timeout).toHaveBeenCalledExactlyOnceWith(10_000)
    expect(logger.error).toHaveBeenCalledExactlyOnceWith(
      { event: 'google_revoke_failed', userId: 'user-1', errorName: 'TimeoutError' },
      'Google token not revoked',
    )
    timeout.mockRestore()
  })

  it('takes invalid_token for an answer only under a 400', async () => {
    send.mockResolvedValue(Response.json({ error: 'invalid_token' }, { status: 401 }))
    expect(await endStoredGrant('user-1', forgotten)).toBe('left')
    expect(logger.error).toHaveBeenCalledExactlyOnceWith(
      { event: 'google_revoke_failed', userId: 'user-1', status: 401 },
      'Google token not revoked',
    )
  })

  it('counts a grant that was already gone as ended, logs nothing and marks nobody', async () => {
    send.mockResolvedValue(gone())
    expect(await endStoredGrant('user-1', forgotten)).toBe('ended')
    expect(logger.error).not.toHaveBeenCalled()
    expect(markGoogleAccountEnded).not.toHaveBeenCalled()
    expect(release).toHaveBeenCalledOnce()
  })

  it('says one may be left when an access token had run out: the grant outlives it', async () => {
    send.mockResolvedValue(gone())
    const accessToken = { token: encryptToken(TOKEN), isAccessToken: true } as const
    expect(await endStoredGrant('user-1', grantOf(accessToken))).toBe('left')
    expect(markGoogleAccountEnded).not.toHaveBeenCalled()
    expect(logger.error).not.toHaveBeenCalled()
  })

  describe('with more than one token', () => {
    const FIRST = { token: encryptToken('first') }
    const SECOND = { token: encryptToken('second') }
    const ACCESS = { token: encryptToken('access'), isAccessToken: true } as const
    const sentTokens = (): (string | null)[] =>
      send.mock.calls.map(([, init]) =>
        ((init as RequestInit).body as URLSearchParams).get('token'),
      )

    it.each([
      ['takes the first that works', [FIRST, SECOND], [], 'ended', ['first']],
      [
        'goes on past one that stopped working',
        [FIRST, SECOND],
        [gone],
        'ended',
        ['first', 'second'],
      ],
      ['goes on to an access token', [FIRST, ACCESS], [gone], 'ended', ['first', 'access']],
      ['goes on past one that cannot be read', [UNREADABLE, SECOND], [], 'ended', ['second']],
      [
        'counts one whose tokens all stopped as over',
        [FIRST, ACCESS],
        [gone, gone],
        'ended',
        ['first', 'access'],
      ],
      [
        'leaves one while a token it cannot read may work',
        [UNREADABLE, SECOND],
        [gone],
        'left',
        ['second'],
      ],
    ])('%s', async (_case, tokens, answers, end, tried) => {
      for (const answer of answers) send.mockResolvedValueOnce(answer())
      expect(await endStoredGrant('user-1', grantOf(...tokens))).toBe(end)
      expect(sentTokens()).toEqual(tried)
      expect(release).toHaveBeenCalledOnce()
    })

    it('goes on past one Google refuses, and leaves the grant if none works', async () => {
      send.mockResolvedValueOnce(new Response(null, { status: 400 })).mockResolvedValueOnce(gone())
      expect(await endStoredGrant('user-1', grantOf(FIRST, SECOND))).toBe('left')
      expect(sentTokens()).toEqual(['first', 'second'])
    })

    it('stops at an answer that is not clear, with one limit for them all', async () => {
      const timeout = vi.spyOn(AbortSignal, 'timeout')
      send.mockResolvedValueOnce(gone()).mockResolvedValueOnce(new Response(null, { status: 503 }))
      expect(await endStoredGrant('user-1', grantOf(FIRST, SECOND, ACCESS))).toBe('left')
      expect(sentTokens()).toEqual(['first', 'second'])
      expect(timeout).toHaveBeenCalledOnce()
      expect(release).not.toHaveBeenCalled()
      timeout.mockRestore()
    })
  })

  it.each([
    ['another reason', () => Response.json({ error: 'invalid_request' }, { status: 400 })],
    ['no reason', () => new Response('<html>', { status: 400 })],
    ['a body that is no object', () => Response.json('no', { status: 400 })],
    ['an empty answer', () => Response.json(null, { status: 400 })],
  ])('is false for a 400 with %s, the status alone logged', async (_case, response) => {
    send.mockResolvedValue(response())
    expect(await endStoredGrant('user-1', forgotten)).toBe('left')
    expect(logger.error).toHaveBeenCalledExactlyOnceWith(
      { event: 'google_revoke_failed', userId: 'user-1', status: 400 },
      'Google token not revoked',
    )
    expect(markGoogleAccountEnded).not.toHaveBeenCalled()
    expect(release).toHaveBeenCalledOnce()
  })

  it('logs, and still says the grant ended, when the rest cannot be marked', async () => {
    markGoogleAccountEnded.mockRejectedValue(new Error('down'))
    expect(await endStoredGrant('user-1', forgotten)).toBe('ended')
    expect(logger.error).toHaveBeenCalledOnce()
  })
})

describe('returnGrant', () => {
  it('revokes a refused grant when nobody holds that Google account', async () => {
    expect(await returnGrant('user-1', refused)).toBe('ended')
    expect(isGoogleAccountHeld).toHaveBeenCalledExactlyOnceWith('google-1')
    expect((await sent()).form).toEqual([['token', TOKEN]])
  })

  it('leaves it when anyone does', async () => {
    isGoogleAccountHeld.mockResolvedValue(true)
    expect(await returnGrant('user-1', refused)).toBe('in-use')
    expect(send).not.toHaveBeenCalled()
  })

  it('leaves it when that cannot be told, and never throws', async () => {
    isGoogleAccountHeld.mockRejectedValue(new Error('down'))
    await expect(returnGrant('user-1', refused)).resolves.toBe('left')
    expect(send).not.toHaveBeenCalled()
    expect(logger.error).toHaveBeenCalledOnce()
    expect(logged()).not.toContain(TOKEN)
  })

  it('never throws when the revoke fails', async () => {
    send.mockRejectedValue(new Error('network'))
    await expect(returnGrant('user-1', refused)).resolves.toBe('left')
  })
})
