import { createAttempts } from './attempts'
import { createOAuthClient, ISSUER, REDIRECT_URI } from './oauth'
import { createSession, type OpenBrowser } from './session'
import { createBreakableStore, createFakeTokenServer, createTestCrypto, reply } from './testing'
import { createTokenStore, TOKENS_KEY } from './token-store'
import { createTokens } from './tokens'

const LIFETIME = 1_800_000
const THIRTY_DAYS = 30 * 86_400_000
const SPIED = ['log', 'info', 'warn', 'error', 'debug'] as const

function setup({ browserTakesAnyLink = false } = {}) {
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
    const options = { tokens, attempts, oauth, openBrowser, browserTakesAnyLink }
    return { tokens, session: createSession(options) }
  }
  const clearCaches = jest.fn(async () => undefined)
  return { server, items, pages, allow, browser, start, clearCaches, ...start() }
}

const nextTick = () => new Promise((resolve) => setTimeout(resolve, 0))

const url = (parameters: Record<string, string>): string =>
  `${REDIRECT_URI}?${new URLSearchParams(parameters).toString()}`

describe('signing in', () => {
  it('goes through the browser and keeps the tokens', async () => {
    const { session, tokens, server, clearCaches, pages, items, start } = setup()
    expect(await session.restore()).toBe('signed_out')
    expect(await session.signIn({ clearCaches })).toEqual({ kind: 'signed_in' })
    expect(server.accepts((await tokens.getAccessToken())!)).toBe(true)
    expect(pages[0]!.searchParams.get('redirect_uri')).toBe(REDIRECT_URI)
    expect([...items.entries.keys()]).toEqual([TOKENS_KEY])
    expect(await start().session.restore()).toBe('signed_in')
  })

  it('clears the caches before the exchange, and again once the new person is in', async () => {
    const { session, server, tokens } = setup()
    const seen: unknown[] = []
    const clearCaches = async () => {
      seen.push([server.received.length, await tokens.getAccessToken()])
    }
    expect(await session.signIn({ clearCaches })).toEqual({ kind: 'signed_in' })
    expect(seen).toEqual([
      [0, null],
      [1, 'access-1'],
    ])
  })

  it('leaves nothing that the person before put in the cache during the exchange', async () => {
    const { session, server } = setup()
    const cache = new Set<string>()
    const clearCaches = async () => cache.clear()
    await session.signIn({ clearCaches })
    const release = server.holdAnswers()
    const signIn = session.signIn({ clearCaches })
    await nextTick()
    cache.add('the week of the person before')
    release()
    expect(await signIn).toEqual({ kind: 'signed_in' })
    expect(cache.size).toBe(0)
  })

  it('undoes the sign-in when the caches cannot be cleared the second time', async () => {
    const { session, server, items } = setup()
    const clearCaches = jest
      .fn<Promise<void>, []>()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('disk'))
    expect(await session.signIn({ clearCaches })).toEqual({ kind: 'storage' })
    await nextTick()
    expect(server.liveSignIns()).toBe(0)
    expect(items.entries.size).toBe(0)
    expect(await session.restore()).toBe('signed_out')
  })

  it('does not bring back the sign-in it replaced when the new one cannot be stored', async () => {
    const { session, server, items, start, clearCaches } = setup()
    await session.signIn({ clearCaches })
    const setItem = items.setItem
    items.setItem = (key, value) =>
      key === TOKENS_KEY ? Promise.reject(new Error('full')) : setItem(key, value)
    const removeItem = items.removeItem
    items.removeItem = async (key) => {
      if (key === TOKENS_KEY) await nextTick()
      await removeItem(key)
    }
    expect(await session.signIn({ clearCaches })).toEqual({ kind: 'storage' })
    expect(await start().session.restore()).toBe('signed_out')
    expect(await session.restore()).toBe('signed_out')
    await nextTick()
    expect(server.liveSignIns()).toBe(0)
  })

  it('says so only once the new sign-in is stored', async () => {
    const { session, items, clearCaches } = setup()
    const setItem = items.setItem
    let store!: () => void
    const stored = new Promise<void>((resolve) => (store = resolve))
    items.setItem = async (key, value) => {
      if (key === TOKENS_KEY) await stored
      await setItem(key, value)
    }
    const settled = jest.fn()
    const signIn = session.signIn({ clearCaches }).then(settled)
    await nextTick()
    await nextTick()
    expect(settled).not.toHaveBeenCalled()
    store()
    await signIn
    expect(settled).toHaveBeenCalledWith({ kind: 'signed_in' })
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

describe('a sign-in that is over before its code is exchanged', () => {
  /** A sign-in that waits for the answer to its code. */
  async function exchanging(before: 'nobody' | 'somebody' = 'nobody') {
    const parts = setup()
    const { session, server, clearCaches } = parts
    if (before === 'somebody') await session.signIn({ clearCaches })
    const release = server.holdAnswers()
    const signIn = session.signIn({ clearCaches })
    await nextTick()
    expect(server.received).toHaveLength(before === 'somebody' ? 2 : 1)
    return { ...parts, release, signIn }
  }

  it.each(['nobody', 'somebody'] as const)(
    'by signing out, with %s signed in before',
    async (before) => {
      const { session, server, items, release, signIn, clearCaches } = await exchanging(before)
      const signOut = session.signOut({ confirm: [], clearCaches })
      await nextTick()
      release()
      expect(await signOut).toMatchObject({ kind: 'signed_out', wiped: true })
      expect(await signIn).toEqual({ kind: 'cancelled' })
      await nextTick()
      expect(server.liveSignIns()).toBe(0)
      expect(items.entries.size).toBe(0)
      expect(await session.restore()).toBe('signed_out')
    },
  )

  it('says cancelled even when the exchange failed', async () => {
    const { session, server, clearCaches } = setup()
    let clears = 0
    const signIn = session.signIn({
      clearCaches: async () => {
        clears += 1
        server.next('silent')
      },
    })
    jest.useFakeTimers()
    await jest.advanceTimersByTimeAsync(0)
    expect(clears).toBe(1)
    void session.signOut({ confirm: [], clearCaches })
    await jest.advanceTimersByTimeAsync(15_000)
    jest.useRealTimers()
    expect(await signIn).toEqual({ kind: 'cancelled' })
  })

  it('goes on when a hook kept the person from signing out', async () => {
    const { session, release, signIn, clearCaches } = await exchanging()
    expect(await session.signOut({ confirm: [async () => false], clearCaches })).toEqual({
      kind: 'kept',
    })
    release()
    expect(await signIn).toEqual({ kind: 'signed_in' })
  })

  it.each<[string, Record<string, string>]>([
    ['a refusal', { code: '', error: 'access_denied' }],
    ['a server fault', { code: '', error: 'invalid_scope' }],
    ['another issuer', { iss: 'https://example.com' }],
    ['another state', { state: 'x' }],
  ])('says cancelled when the sign-out came before %s was read', async (_, extra) => {
    const { session, browser, items, allow, clearCaches } = setup()
    let signOut: Promise<unknown> = Promise.resolve()
    const getItem = items.getItem
    browser.open = async (page) => {
      items.getItem = (key) => {
        items.getItem = getItem
        signOut = session.signOut({ confirm: [], clearCaches })
        return getItem(key)
      }
      const link = new URL(allow(new URL(page), extra))
      if (extra.code === '') link.searchParams.delete('code')
      return { type: 'success', url: link.toString() }
    }
    expect(await session.signIn({ clearCaches })).toEqual({ kind: 'cancelled' })
    expect(await signOut).toMatchObject({ kind: 'signed_out' })
  })

  it('asks for no tokens when the sign-out came while the caches were cleared', async () => {
    const { session, server, clearCaches } = setup()
    const signIn = session.signIn({
      clearCaches: async () => {
        await session.signOut({ confirm: [], clearCaches })
      },
    })
    expect(await signIn).toEqual({ kind: 'cancelled' })
    expect(server.received).toEqual([])
  })

  it('by signing out while the new tokens are being stored', async () => {
    const { session, server, items, clearCaches } = setup()
    let signOut: Promise<unknown> = Promise.resolve()
    const setItem = items.setItem
    items.setItem = async (key, value) => {
      if (key === TOKENS_KEY) signOut = session.signOut({ confirm: [], clearCaches })
      await nextTick()
      await setItem(key, value)
    }
    expect(await session.signIn({ clearCaches })).toEqual({ kind: 'cancelled' })
    expect(await signOut).toEqual({ kind: 'signed_out', revoked: true, wiped: true })
    expect(server.liveSignIns()).toBe(0)
    expect(items.entries.size).toBe(0)
  })

  it('does not hold up the next one', async () => {
    const { session, server, tokens, release, signIn, clearCaches } = await exchanging()
    await session.signOut({ confirm: [], clearCaches })
    server.holdAnswers()()
    expect(await session.signIn({ clearCaches })).toEqual({ kind: 'signed_in' })
    release()
    expect(await signIn).toEqual({ kind: 'cancelled' })
    await nextTick()
    expect(server.liveSignIns()).toBe(1)
    expect(server.accepts((await tokens.getAccessToken())!)).toBe(true)
  })

  it('leaves the next one shared between two taps when it ends', async () => {
    const { session, browser, pages, release, signIn, clearCaches } = await exchanging()
    await session.signOut({ confirm: [], clearCaches })
    browser.open = () => new Promise(() => undefined)
    void session.signIn({ clearCaches })
    release()
    expect(await signIn).toEqual({ kind: 'cancelled' })
    void session.signIn({ clearCaches })
    await nextTick()
    expect(pages).toHaveLength(2)
  })

  it('leaves the attempt of the next one when it ends without one of its own', async () => {
    const { session, items, browser, allow, clearCaches } = setup()
    let link = ''
    browser.open = async (page) => {
      link = allow(new URL(page))
      return { type: 'dismiss' }
    }
    const setItem = items.setItem
    items.setItem = async () => {
      items.setItem = setItem
      await nextTick()
      throw new Error('full')
    }
    const signIn = session.signIn({ clearCaches })
    const signOut = session.signOut({ confirm: [], clearCaches })
    // Until the sign-out dropped the first one, but not until that one failed.
    await Promise.resolve()
    await Promise.resolve()
    const next = session.signIn({ clearCaches })
    expect(await signIn).toEqual({ kind: 'storage' })
    await Promise.all([signOut, next])
    expect(await session.completeFromLink(link, { clearCaches })).toEqual({ kind: 'signed_in' })
  })

  it('leaves the attempt of the next one when its browser fails only then', async () => {
    const { session, browser, allow, clearCaches } = setup()
    let fail!: () => void
    browser.open = () =>
      new Promise((_, reject) => {
        fail = () => reject(new Error('No matching browser activity found'))
      })
    const signIn = session.signIn({ clearCaches })
    await nextTick()
    await session.signOut({ confirm: [], clearCaches })
    let link = ''
    browser.open = async (page) => {
      link = allow(new URL(page))
      return { type: 'dismiss' }
    }
    await session.signIn({ clearCaches })
    fail()
    expect(await signIn).toEqual({ kind: 'no_browser' })
    expect(await session.completeFromLink(link, { clearCaches })).toEqual({ kind: 'signed_in' })
  })

  /** Two at once: the browser said "closed", its link came late, and a second one was started. */
  async function two() {
    const parts = setup()
    const { session, server, browser, allow, clearCaches } = parts
    const allowed = browser.open
    let link = ''
    browser.open = async (page) => {
      link = allow(new URL(page))
      return { type: 'dismiss' }
    }
    await session.signIn({ clearCaches })
    const releaseOlder = server.holdAnswers()
    const older = session.completeFromLink(link, { clearCaches })
    await nextTick()
    browser.open = allowed
    const releaseNewer = server.holdAnswers()
    const newer = session.signIn({ clearCaches })
    await nextTick()
    expect(server.received).toHaveLength(2)
    return { ...parts, older, newer, releaseOlder, releaseNewer }
  }

  it('by a newer one that finished', async () => {
    const { server, tokens, older, newer, releaseOlder, releaseNewer } = await two()
    releaseNewer()
    expect(await newer).toEqual({ kind: 'signed_in' })
    const token = await tokens.getAccessToken()
    releaseOlder()
    expect(await older).toEqual({ kind: 'cancelled' })
    await nextTick()
    expect(await tokens.getAccessToken()).toBe(token)
    expect(server.accepts(token!)).toBe(true)
    expect(server.liveSignIns()).toBe(1)
  })

  it('but not by an older one that finished', async () => {
    const { server, tokens, older, newer, releaseOlder, releaseNewer } = await two()
    releaseOlder()
    expect(await older).toEqual({ kind: 'signed_in' })
    const token = await tokens.getAccessToken()
    releaseNewer()
    expect(await newer).toEqual({ kind: 'signed_in' })
    await nextTick()
    expect(await tokens.getAccessToken()).not.toBe(token)
    expect(server.liveSignIns()).toBe(1)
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
    [
      'a code and a fault',
      (state, code) => ({ code, error: 'server_error', state, iss: ISSUER }),
      'try_again',
    ],
    [
      'a code and a refusal',
      (state, code) => ({ code, error: 'access_denied', state, iss: ISSUER }),
      'try_again',
    ],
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
      expect(await session.completeFromLink(foreign, { clearCaches })).toEqual({ kind: 'ignored' })
      return { type: 'success', url: allow(new URL(page)) }
    }
    expect(await session.signIn({ clearCaches })).toEqual({ kind: 'signed_in' })
  })

  it.each<[string, string]>([
    ['no state', url({ code: 'x', iss: ISSUER })],
    ['a state of its own', url({ code: 'x', state: 'x', iss: ISSUER })],
    ['parts that cannot be read', `${REDIRECT_URI}?code=%E0%A4%A&state=x`],
    ['a longer address', `${REDIRECT_URI}s?code=x`],
  ])(
    'on Android another app sends a link with %s: the real one still signs in',
    async (_, link) => {
      const { session, browser, allow, clearCaches } = setup({ browserTakesAnyLink: true })
      let real = ''
      browser.open = async (page) => {
        real = allow(new URL(page))
        return { type: 'success', url: link }
      }
      expect(await session.signIn({ clearCaches })).toEqual({ kind: 'ignored' })
      expect(await session.completeFromLink(real, { clearCaches })).toEqual({ kind: 'signed_in' })
    },
  )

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

it('ignores a foreign link that comes weeks after a sign-in that was given up', async () => {
  const clock = jest.spyOn(Date, 'now')
  const { session, browser, items, clearCaches } = setup()
  browser.open = async () => ({ type: 'cancel' })
  await session.signIn({ clearCaches })
  clock.mockReturnValue(Date.now() + THIRTY_DAYS)
  const link = url({ code: 'x', state: 'x', iss: ISSUER })
  expect(await session.completeFromLink(link, { clearCaches })).toEqual({ kind: 'ignored' })
  expect(items.entries.size).toBe(0)
  clock.mockRestore()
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

  it('stays signed in when a hook throws at once', async () => {
    const { session, clearCaches } = setup()
    await session.signIn({ clearCaches })
    const broken = (): Promise<boolean> => {
      throw new Error('made up')
    }
    expect(await session.signOut({ confirm: [broken], clearCaches })).toEqual({ kind: 'kept' })
    expect(await session.restore()).toBe('signed_in')
  })

  describe('while the hooks still ask', () => {
    /** Somebody is signed in and asked to sign out; `agree` is the answer to the hook. */
    async function asking() {
      const parts = setup()
      const { session, browser, allow, clearCaches } = parts
      const allowed = browser.open
      await session.signIn({ clearCaches })
      const links: string[] = []
      browser.open = async (page) => {
        links.push(allow(new URL(page)))
        return { type: 'dismiss' }
      }
      await session.signIn({ clearCaches })
      let agree!: () => void
      const agreed = new Promise<boolean>((resolve) => (agree = () => resolve(true)))
      const signOut = session.signOut({ confirm: [() => agreed], clearCaches })
      return { ...parts, allowed, links, agree, signOut }
    }

    it('keeps the attempt of a sign-in that starts', async () => {
      const { session, server, links, agree, signOut, clearCaches } = await asking()
      await session.signIn({ clearCaches })
      agree()
      expect(await signOut).toEqual({ kind: 'signed_out', revoked: true, wiped: true })
      expect(await session.completeFromLink(links[1]!, { clearCaches })).toEqual({
        kind: 'signed_in',
      })
      expect(server.liveSignIns()).toBe(1)
    })

    it('keeps a sign-in that starts and has its answer already', async () => {
      const { session, server, browser, allowed, agree, signOut, clearCaches } = await asking()
      browser.open = allowed
      const release = server.holdAnswers()
      const signIn = session.signIn({ clearCaches })
      await nextTick()
      agree()
      await nextTick()
      release()
      expect(await signOut).toMatchObject({ kind: 'signed_out' })
      expect(await signIn).toEqual({ kind: 'signed_in' })
      expect(await session.restore()).toBe('signed_in')
      expect(server.liveSignIns()).toBe(1)
    })

    it('keeps a sign-in that finishes before the answer', async () => {
      const { session, server, tokens, browser, allowed, agree, signOut, clearCaches } =
        await asking()
      browser.open = allowed
      expect(await session.signIn({ clearCaches })).toEqual({ kind: 'signed_in' })
      agree()
      expect(await signOut).toEqual({ kind: 'kept' })
      expect(server.accepts((await tokens.getAccessToken())!)).toBe(true)
      expect(server.liveSignIns()).toBe(1)
    })

    /** The keychain takes no new attempt: the one before is what stays on the phone. */
    function takesNoAttempt(items: ReturnType<typeof setup>['items']): () => void {
      const { setItem, removeItem } = items
      items.setItem = () => Promise.reject(new Error('locked'))
      items.removeItem = () => Promise.reject(new Error('locked'))
      return () => Object.assign(items, { setItem, removeItem })
    }

    it.each(['before', 'after'] as const)(
      'drops the older sign-in when the keychain took no newer one, %s the answer',
      async (when) => {
        const { session, items, links, agree, signOut, start, clearCaches } = await asking()
        const setItem = items.setItem
        items.setItem = async () => {
          if (when === 'after') await nextTick()
          throw new Error('full')
        }
        const signIn = session.signIn({ clearCaches })
        if (when === 'before') await signIn
        agree()
        expect(await signOut).toMatchObject({ kind: 'signed_out' })
        expect(await signIn).toEqual({ kind: 'storage' })
        items.setItem = setItem

        const link = links[0]!
        expect(await start().session.completeFromLink(link, { clearCaches })).toEqual({
          kind: 'ignored',
        })
      },
    )

    it('drops the older sign-in when the keychain could not even remove it', async () => {
      const { session, server, items, links, agree, signOut, clearCaches } = await asking()
      const unlock = takesNoAttempt(items)
      expect(await session.signIn({ clearCaches })).toEqual({ kind: 'storage' })
      agree()
      await signOut
      unlock()
      expect(await session.completeFromLink(links[0]!, { clearCaches })).toEqual({
        kind: 'ignored',
      })
      expect(server.liveSignIns()).toBe(0)
    })

    it('drops a sign-in from before, also when its link comes only now', async () => {
      const { session, server, links, agree, signOut, clearCaches } = await asking()
      const release = server.holdAnswers()
      const linked = session.completeFromLink(links[0]!, { clearCaches })
      await nextTick()
      agree()
      await nextTick()
      release()
      expect(await linked).toEqual({ kind: 'cancelled' })
      expect(await signOut).toMatchObject({ kind: 'signed_out' })
      await nextTick()
      expect(server.liveSignIns()).toBe(0)
    })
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

describe('what has to stop before the tokens change', () => {
  /** Somebody is signed in, and what they leave behind stops only when `stop` is called. */
  async function leaving() {
    const parts = setup()
    const { session, clearCaches } = parts
    await session.signIn({ clearCaches })
    const stops: (() => void)[] = []
    const job = jest.fn(() => new Promise<void>((resolve) => void stops.push(resolve)))
    session.beforeChange(job)
    return { ...parts, job, stops }
  }

  it('is waited for by a new sign-in, once it has its tokens', async () => {
    const { session, server, tokens, stops, clearCaches } = await leaving()
    const signIn = session.signIn({ clearCaches })
    await nextTick()
    expect(server.received).toHaveLength(2)
    expect(await tokens.getAccessToken()).toBe('access-1')
    stops[0]!()
    expect(await signIn).toEqual({ kind: 'signed_in' })
    expect(await tokens.getAccessToken()).toBe('access-2')
    expect(stops).toHaveLength(1)
  })

  it('goes on when a new sign-in fails before that', async () => {
    const { session, server, job, clearCaches } = await leaving()
    server.next('offline')
    expect(await session.signIn({ clearCaches })).toEqual({ kind: 'offline' })
    expect(job).not.toHaveBeenCalled()
  })

  it('is waited for by a sign-out', async () => {
    const { session, tokens, stops, clearCaches } = await leaving()
    const signOut = session.signOut({ confirm: [], clearCaches })
    await nextTick()
    expect(await tokens.getAccessToken()).toBe('access-1')
    stops[0]!()
    expect(await signOut).toEqual({ kind: 'signed_out', revoked: true, wiped: true })
    expect(stops).toHaveLength(1)
  })

  it('is left alone when a hook keeps the person', async () => {
    const { session, job, clearCaches } = await leaving()
    await session.signOut({ confirm: [async () => false], clearCaches })
    expect(job).not.toHaveBeenCalled()
  })

  it('signs nobody in when it cannot, so that the next person takes nothing over', async () => {
    const { session, server, clearCaches } = await leaving()
    session.beforeChange(() => Promise.reject(new Error('disk')))
    expect(await session.signIn({ clearCaches })).toEqual({ kind: 'storage' })
    await nextTick()
    expect(await session.restore()).toBe('signed_out')
    expect(server.liveSignIns()).toBe(0)
  })

  it('does not keep a person who signs out when it cannot', async () => {
    const { session, clearCaches } = await leaving()
    session.beforeChange(() => Promise.reject(new Error('disk')))
    expect(await session.signOut({ confirm: [], clearCaches })).toEqual({
      kind: 'signed_out',
      revoked: true,
      wiped: false,
    })
  })

  it('ends a sign-in that waits for it when the person signs out', async () => {
    const { session, server, stops, clearCaches } = await leaving()
    const signIn = session.signIn({ clearCaches })
    await nextTick()
    const signOut = session.signOut({ confirm: [], clearCaches })
    await nextTick()
    stops.forEach((stop) => stop())
    expect(await signIn).toEqual({ kind: 'cancelled' })
    expect(await signOut).toMatchObject({ kind: 'signed_out' })
    await nextTick()
    expect(server.liveSignIns()).toBe(0)
  })

  /** A sign-in from the browser, and its link: it can come at any time after. */
  async function linkOf({ session, browser, allow, clearCaches }: ReturnType<typeof setup>) {
    const allowed = browser.open
    let link = ''
    browser.open = async (page) => {
      link = allow(new URL(page))
      return { type: 'dismiss' }
    }
    await session.signIn({ clearCaches })
    browser.open = allowed
    return link
  }

  it('is asked of the older of two sign-ins too, when that one lands in between', async () => {
    const parts = await leaving()
    const { session, tokens, server, stops, clearCaches } = parts
    const older = session.completeFromLink(await linkOf(parts), { clearCaches })
    await nextTick()
    const newer = session.signIn({ clearCaches })
    await nextTick()
    expect(stops).toHaveLength(2)
    stops[0]!()
    expect(await older).toEqual({ kind: 'signed_in' })
    stops[1]!()
    await nextTick()
    expect(await tokens.getAccessToken()).toBe('access-2')
    expect(stops).toHaveLength(3)
    stops[2]!()
    expect(await newer).toEqual({ kind: 'signed_in' })
    expect(await tokens.getAccessToken()).toBe('access-3')
    await nextTick()
    expect(server.liveSignIns()).toBe(1)
  })

  it('is not asked of a newer sign-in that landed while a hook still asked', async () => {
    const { session, job, stops, clearCaches } = await leaving()
    let agree!: () => void
    const agreed = new Promise<boolean>((resolve) => (agree = () => resolve(true)))
    const signOut = session.signOut({ confirm: [() => agreed], clearCaches })
    const newer = session.signIn({ clearCaches })
    await nextTick()
    stops[0]!()
    expect(await newer).toEqual({ kind: 'signed_in' })
    agree()
    await nextTick()
    expect(job).toHaveBeenCalledTimes(1)
    expect(await signOut).toEqual({ kind: 'kept' })
  })

  it('lets a newer sign-in live that lands while a sign-out waits for it', async () => {
    const parts = await leaving()
    const { session, server, stops, clearCaches } = parts
    let agree!: () => void
    const agreed = new Promise<boolean>((resolve) => (agree = () => resolve(true)))
    const signOut = session.signOut({ confirm: [() => agreed], clearCaches })
    const newer = session.signIn({ clearCaches })
    await nextTick()
    agree()
    await nextTick()
    expect(stops).toHaveLength(2)
    stops[0]!()
    expect(await newer).toEqual({ kind: 'signed_in' })
    stops[1]!()
    expect(await signOut).toEqual({ kind: 'kept' })
    expect(await session.restore()).toBe('signed_in')
    expect(server.liveSignIns()).toBe(1)
  })
})

it('tells an answer to the person before from one to the person now', async () => {
  const { session, clearCaches } = setup()
  await session.signIn({ clearCaches })
  const mark = session.mark()
  expect(session.isCurrent(mark)).toBe(true)
  await session.signOut({ confirm: [], clearCaches })
  expect(session.isCurrent(mark)).toBe(false)
  await session.signIn({ clearCaches })
  expect(session.isCurrent(mark)).toBe(false)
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
