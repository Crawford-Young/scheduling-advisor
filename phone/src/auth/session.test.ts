import { createAttempts } from './attempts'
import { createOAuthClient, ISSUER, REDIRECT_URI } from './oauth'
import { createSession, type OpenBrowser } from './session'
import { createBreakableStore, createFakeTokenServer, createTestCrypto, reply } from './testing'
import { createTokenStore, TOKENS_KEY } from './token-store'
import { createTokens } from './tokens'

const LIFETIME = 1_800_000
const SPIED = ['log', 'info', 'warn', 'error', 'debug'] as const

function setup() {
  const server = createFakeTokenServer()
  const items = createBreakableStore()
  const oauth = createOAuthClient({ fetch: server.fetch })
  const pages: URL[] = []

  /** What the person does on the consent page: the address the browser comes back with. */
  function allow(page: URL, extra: Record<string, string> = {}): string {
    const answer = new URLSearchParams({
      code: server.issueCode(page.searchParams.get('code_challenge')!),
      state: page.searchParams.get('state')!,
      iss: ISSUER,
      ...extra,
    })
    return `${REDIRECT_URI}?${answer.toString()}`
  }

  const browser = {
    open: (async (url) => ({ type: 'success', url: allow(new URL(url)) })) as OpenBrowser,
  }
  const start = () => {
    const tokens = createTokens({ store: createTokenStore(items), oauth })
    const attempts = createAttempts({ items, crypto: createTestCrypto() })
    const openBrowser: OpenBrowser = (url, redirect) => {
      pages.push(new URL(url))
      return browser.open(url, redirect)
    }
    return { tokens, session: createSession({ tokens, attempts, oauth, openBrowser }) }
  }
  const clearCaches = jest.fn(async () => undefined)
  return { server, items, pages, allow, browser, start, clearCaches, ...start() }
}

const url = (parameters: Record<string, string>): string =>
  `${REDIRECT_URI}?${new URLSearchParams(parameters).toString()}`

describe('signing in', () => {
  it('goes through the browser and keeps the tokens', async () => {
    const { session, tokens, server, clearCaches, pages, items, start } = setup()
    expect(await session.restore()).toBe('signed_out')
    expect(await session.signIn({ clearCaches })).toEqual({ kind: 'signed_in' })
    expect(server.accepts((await tokens.getAccessToken())!)).toBe(true)
    expect(clearCaches).toHaveBeenCalledTimes(1)
    expect(pages[0]!.searchParams.get('redirect_uri')).toBe(REDIRECT_URI)
    expect([...items.entries.keys()]).toEqual([TOKENS_KEY])
    expect(await start().session.restore()).toBe('signed_in')
  })

  it('clears the caches before the new person is signed in', async () => {
    const { session, items } = setup()
    const clearCaches = jest.fn(async () => {
      expect(items.entries.has(TOKENS_KEY)).toBe(false)
    })
    expect(await session.signIn({ clearCaches })).toEqual({ kind: 'signed_in' })
    expect(clearCaches).toHaveBeenCalledTimes(1)
  })

  it('does not sign in when the caches cannot be cleared', async () => {
    const { session, server } = setup()
    const clearCaches = () => Promise.reject(new Error('disk'))
    expect(await session.signIn({ clearCaches })).toEqual({ kind: 'storage' })
    expect(server.received).toEqual([])
    expect(await session.restore()).toBe('signed_out')
  })

  it('opens the browser once for two taps', async () => {
    const { session, pages, clearCaches } = setup()
    const results = await Promise.all([
      session.signIn({ clearCaches }),
      session.signIn({ clearCaches }),
    ])
    expect(results).toEqual([{ kind: 'signed_in' }, { kind: 'signed_in' }])
    expect(pages).toHaveLength(1)
    await session.signIn({ clearCaches })
    expect(pages).toHaveLength(2)
  })

  it('revokes the sign-in it replaces', async () => {
    const { session, server, clearCaches } = setup()
    await session.signIn({ clearCaches })
    await session.signIn({ clearCaches })
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(server.liveSignIns()).toBe(1)
  })
})

describe('the link that Android also hands to the app', () => {
  it('finishes the sign-in after the app was closed', async () => {
    const { session, start, browser, allow, clearCaches } = setup()
    let link = ''
    browser.open = (page) => {
      link = allow(new URL(page))
      return new Promise(() => undefined)
    }
    void session.signIn({ clearCaches })
    await new Promise((resolve) => setTimeout(resolve, 0))

    const { session: restarted, tokens } = start()
    expect(await restarted.completeFromLink(link, { clearCaches })).toEqual({ kind: 'signed_in' })
    expect(await tokens.getAccessToken()).not.toBeNull()
  })

  it('and the browser at once: one signs in, the other does nothing', async () => {
    const { session, server, browser, allow, clearCaches } = setup()
    let linked: Promise<unknown> = Promise.resolve()
    browser.open = async (page) => {
      const link = allow(new URL(page))
      linked = session.completeFromLink(link, { clearCaches })
      return { type: 'success', url: link }
    }
    const kinds = [await session.signIn({ clearCaches }), await linked]
    expect(kinds).toContainEqual({ kind: 'signed_in' })
    expect(kinds).toContainEqual({ kind: 'ignored' })
    expect(server.received).toHaveLength(1)
    expect(server.liveSignIns()).toBe(1)
  })

  it('still works when the browser said it was closed first', async () => {
    const { session, browser, allow, clearCaches } = setup()
    let link = ''
    browser.open = async (page) => {
      link = allow(new URL(page))
      return { type: 'dismiss' }
    }
    expect(await session.signIn({ clearCaches })).toEqual({ kind: 'cancelled' })
    expect(await session.completeFromLink(link, { clearCaches })).toEqual({ kind: 'signed_in' })
  })

  it('never spends a code twice when the link comes again', async () => {
    const { session, server, browser, allow, clearCaches } = setup()
    let link = ''
    browser.open = async (page) => {
      link = allow(new URL(page))
      return { type: 'success', url: link }
    }
    await session.signIn({ clearCaches })
    expect(await session.completeFromLink(link, { clearCaches })).toEqual({ kind: 'ignored' })
    expect(server.received).toHaveLength(1)
    expect(server.liveSignIns()).toBe(1)
  })

  it('is ignored when no sign-in is pending', async () => {
    const { session, server, clearCaches } = setup()
    for (const link of [url({ code: 'c', state: 's', iss: ISSUER }), REDIRECT_URI, 'other:/x']) {
      expect(await session.completeFromLink(link, { clearCaches })).toEqual({ kind: 'ignored' })
    }
    expect(server.received).toEqual([])
    expect(clearCaches).not.toHaveBeenCalled()
  })
})

describe('what can go wrong', () => {
  it.each<[string, (state: string, code: string) => Record<string, string>, string]>([
    ['another state', (_, code) => ({ code, state: 'x', iss: ISSUER }), 'try_again'],
    ['no state', (_, code) => ({ code, iss: ISSUER }), 'try_again'],
    ['another issuer', (state, code) => ({ code, state, iss: 'https://example.com' }), 'try_again'],
    ['no issuer', (state, code) => ({ code, state }), 'try_again'],
    ['no code', (state) => ({ state, iss: ISSUER }), 'try_again'],
    ['a refusal', (state) => ({ error: 'access_denied', state, iss: ISSUER }), 'refused'],
    ['a server fault', (state) => ({ error: 'invalid_scope', state, iss: ISSUER }), 'try_again'],
  ])('the browser comes back with %s', async (_, answer, kind) => {
    const { session, server, browser, clearCaches } = setup()
    browser.open = async (page) => {
      const { searchParams } = new URL(page)
      const code = server.issueCode(searchParams.get('code_challenge')!)
      return { type: 'success', url: url(answer(searchParams.get('state')!, code)) }
    }
    expect(await session.signIn({ clearCaches })).toEqual({ kind })
    expect(server.received).toEqual([])
    expect(clearCaches).not.toHaveBeenCalled()
    expect(await session.restore()).toBe('signed_out')
  })

  it('a link with another state does not spoil the sign-in under way', async () => {
    const { session, browser, allow, clearCaches } = setup()
    browser.open = async (page) => {
      const foreign = url({ code: 'x', state: 'x', iss: ISSUER })
      expect(await session.completeFromLink(foreign, { clearCaches })).toEqual({
        kind: 'try_again',
      })
      return { type: 'success', url: allow(new URL(page)) }
    }
    expect(await session.signIn({ clearCaches })).toEqual({ kind: 'signed_in' })
  })

  it.each([{ type: 'cancel' }, { type: 'dismiss' }, { type: 'locked' }, { type: 'success' }])(
    'the browser says %j',
    async (result) => {
      const { session, browser, clearCaches } = setup()
      browser.open = async () => result
      expect(await session.signIn({ clearCaches })).toEqual({ kind: 'cancelled' })
    },
  )

  it('there is no browser', async () => {
    const { session, browser, items, clearCaches } = setup()
    browser.open = () => Promise.reject(new Error('No matching browser activity found'))
    expect(await session.signIn({ clearCaches })).toEqual({ kind: 'no_browser' })
    expect(items.entries.size).toBe(0)
  })

  it.each([
    ['no network', 'offline' as const, { kind: 'offline' }],
    ['a 429', reply(429, '', { 'Retry-After': '60' }), { kind: 'busy', retryAfterSec: 60 }],
    ['a 503', reply(503), { kind: 'busy' }],
    ['a code that ran out', reply(400, { error: 'invalid_grant' }), { kind: 'try_again' }],
    ['an unknown answer', reply(200, '<html>'), { kind: 'try_again' }],
  ])('the exchange meets %s', async (_, mishap, result) => {
    const { session, server, clearCaches } = setup()
    server.next(mishap)
    expect(await session.signIn({ clearCaches })).toEqual(result)
    expect(await session.restore()).toBe('signed_out')
    expect(await session.signIn({ clearCaches })).toEqual({ kind: 'signed_in' })
  })

  it('the keychain is locked', async () => {
    const { session, items, browser, allow, pages, clearCaches } = setup()
    items.locked = true
    expect(await session.signIn({ clearCaches })).toEqual({ kind: 'storage' })
    expect(pages).toEqual([])

    items.locked = false
    browser.open = async (page) => {
      items.locked = true
      return { type: 'success', url: allow(new URL(page)) }
    }
    expect(await session.signIn({ clearCaches })).toEqual({ kind: 'storage' })
  })

  it('the sign-in took over ten minutes', async () => {
    const clock = jest.spyOn(Date, 'now')
    const { session, browser, allow, clearCaches } = setup()
    browser.open = async (page) => {
      clock.mockReturnValue(Date.now() + 600_001)
      return { type: 'success', url: allow(new URL(page)) }
    }
    expect(await session.signIn({ clearCaches })).toEqual({ kind: 'try_again' })
    clock.mockRestore()
  })
})

describe('signing out', () => {
  const yes = async () => true

  async function signedIn() {
    const parts = setup()
    await parts.session.signIn({ clearCaches: parts.clearCaches })
    parts.clearCaches.mockClear()
    return parts
  }

  it('revokes, then leaves nothing on the phone', async () => {
    const { session, tokens, server, items, clearCaches } = await signedIn()
    const confirm = [jest.fn(yes), jest.fn(yes)]
    expect(await session.signOut({ confirm, clearCaches })).toEqual({
      kind: 'signed_out',
      revoked: true,
      wiped: true,
    })
    for (const ask of confirm) expect(ask).toHaveBeenCalledTimes(1)
    expect(server.liveSignIns()).toBe(0)
    expect(items.entries.size).toBe(0)
    expect(clearCaches).toHaveBeenCalledTimes(1)
    expect(await tokens.getAccessToken()).toBeNull()
  })

  it.each([
    ['says no', async () => false],
    ['fails', () => Promise.reject(new Error('no'))],
  ])('stays signed in when a hook %s', async (_, ask) => {
    const { session, server, clearCaches } = await signedIn()
    const later = jest.fn(yes)
    expect(await session.signOut({ confirm: [yes, ask, later], clearCaches })).toEqual({
      kind: 'kept',
    })
    expect(later).not.toHaveBeenCalled()
    expect(clearCaches).not.toHaveBeenCalled()
    expect(server.liveSignIns()).toBe(1)
    expect(await session.restore()).toBe('signed_in')
  })

  it('wipes even when the server cannot be told', async () => {
    const { session, server, items, clearCaches } = await signedIn()
    server.next('offline')
    expect(await session.signOut({ confirm: [], clearCaches })).toEqual({
      kind: 'signed_out',
      revoked: false,
      wiped: true,
    })
    expect(items.entries.size).toBe(0)
    expect(clearCaches).toHaveBeenCalledTimes(1)
  })

  it('says when something was left on the phone', async () => {
    const first = await signedIn()
    const failing = () => Promise.reject(new Error('disk'))
    expect(await first.session.signOut({ confirm: [], clearCaches: failing })).toEqual({
      kind: 'signed_out',
      revoked: true,
      wiped: false,
    })

    jest.useFakeTimers()
    const second = await signedIn()
    second.items.locked = true
    expect(await second.session.signOut({ confirm: [], clearCaches: second.clearCaches })).toEqual({
      kind: 'signed_out',
      revoked: true,
      wiped: false,
    })
    jest.useRealTimers()
  })

  it('has nothing to revoke when already signed out', async () => {
    const { session, server, clearCaches } = setup()
    expect(await session.signOut({ confirm: [], clearCaches })).toEqual({
      kind: 'signed_out',
      revoked: true,
      wiped: true,
    })
    expect(server.received).toEqual([])
  })

  it('cannot know what to revoke behind a locked keychain', async () => {
    jest.useFakeTimers()
    const { session, items, clearCaches } = setup()
    items.locked = true
    expect(await session.signOut({ confirm: [], clearCaches })).toEqual({
      kind: 'signed_out',
      revoked: false,
      wiped: false,
    })
    jest.useRealTimers()
  })

  it('drops a sign-in that was still open in the browser', async () => {
    const { session, browser, allow, clearCaches } = setup()
    let link = ''
    browser.open = async (page) => {
      link = allow(new URL(page))
      return { type: 'dismiss' }
    }
    await session.signIn({ clearCaches })
    await session.signOut({ confirm: [], clearCaches })
    expect(await session.completeFromLink(link, { clearCaches })).toEqual({ kind: 'ignored' })
  })

  describe('during a refresh', () => {
    beforeEach(() => {
      jest.useFakeTimers()
    })
    afterEach(() => {
      jest.useRealTimers()
    })

    async function refreshing() {
      const parts = await signedIn()
      jest.setSystemTime(Date.now() + LIFETIME)
      const release = parts.server.holdAnswers()
      const call = parts.tokens.getAccessToken()
      await jest.advanceTimersByTimeAsync(0)
      expect(parts.server.refreshes()).toBe(1)
      return { ...parts, release, call }
    }

    it('revokes the newest token and never comes back', async () => {
      const { session, server, items, release, call, clearCaches } = await refreshing()
      const signOut = session.signOut({ confirm: [], clearCaches })
      await jest.advanceTimersByTimeAsync(1_000)
      release()
      expect(await signOut).toEqual({ kind: 'signed_out', revoked: true, wiped: true })
      expect(await call).toBeNull()
      const last = server.received.at(-1)!
      expect(last.form.get('token')).toBe('refresh-2')
      expect(server.liveSignIns()).toBe(0)
      expect(items.entries.size).toBe(0)
      expect(await session.restore()).toBe('signed_out')
    })

    it('takes five seconds at most, and still revokes afterwards', async () => {
      const { session, server, release, clearCaches } = await refreshing()
      const settled = jest.fn()
      void session.signOut({ confirm: [], clearCaches }).then(settled)
      await jest.advanceTimersByTimeAsync(4_999)
      expect(settled).not.toHaveBeenCalled()
      await jest.advanceTimersByTimeAsync(1)
      expect(settled).toHaveBeenCalledWith({ kind: 'signed_out', revoked: false, wiped: true })
      release()
      await jest.advanceTimersByTimeAsync(0)
      expect(server.received.at(-1)!.form.get('token')).toBe('refresh-2')
      expect(server.liveSignIns()).toBe(0)
    })
  })
})

it('keeps codes, verifiers and tokens out of results, errors and logs', async () => {
  const spies = SPIED.map((level) => jest.spyOn(console, level))
  const { session, server, items, browser, allow, clearCaches } = setup()
  const results: unknown[] = [await session.signIn({ clearCaches })]
  server.next(reply(400, { error: 'invalid_grant', error_description: 'code-2 access-1' }))
  results.push(await session.signIn({ clearCaches }))
  browser.open = async (page) => ({ type: 'success', url: `${allow(new URL(page))}&state=x` })
  results.push(await session.signIn({ clearCaches }))
  results.push(await session.signOut({ confirm: [], clearCaches }))
  expect(JSON.stringify(results)).not.toMatch(/code-|access-|refresh-|[0-9a-f]{64}/)
  expect(items.entries.size).toBe(0)
  for (const spy of spies) {
    expect(spy).not.toHaveBeenCalled()
    spy.mockRestore()
  }
})
