import { API_BASE_URL } from '@/config'
import { createApiClient } from '@/api/client'

import { createOAuthClient } from './oauth'
import { createBreakableStore, createFakeTokenServer, reply } from './testing'
import { createTokenStore, TOKENS_KEY } from './token-store'
import { createTokens, TokensUnavailableError } from './tokens'

const HOUR = 3_600_000
const LIFETIME = 1_800_000
const MINUTE = 60_000
const PROFILE = {
  name: null,
  timeZone: 'America/Chicago',
  massUnit: 'kg',
  distanceUnit: 'km',
  use24h: false,
}

/** A phone that signed in an hour ago, unless told otherwise: its access token has run out. */
async function setup({ expiresIn = -HOUR }: { readonly expiresIn?: number } = {}) {
  const server = createFakeTokenServer()
  const items = createBreakableStore()
  const store = createTokenStore(items)
  const first = server.signIn()
  await store.save({ ...first, expiresAt: Date.now() + expiresIn })
  /** The app started again: only what was stored is left. */
  const start = () => createTokens({ store, oauth: createOAuthClient({ fetch: server.fetch }) })
  const stored = () => JSON.parse(items.entries.get(TOKENS_KEY) ?? 'null') as unknown
  return { server, items, first, start, stored, tokens: start() }
}

const kindOf = async (call: Promise<unknown>) =>
  call.then(
    () => 'answered',
    (error: unknown) => (error instanceof TokensUnavailableError ? 'unavailable' : 'other'),
  )

beforeEach(() => {
  jest.useFakeTimers()
})

afterEach(() => {
  jest.useRealTimers()
})

describe('starting', () => {
  it('is signed in without asking the server, so it works offline', async () => {
    const { tokens, server } = await setup()
    expect(await tokens.restore()).toBe('signed_in')
    expect(server.received).toEqual([])
  })

  it('is signed out with nothing stored', async () => {
    const { items, tokens } = await setup()
    items.entries.clear()
    expect(await tokens.restore()).toBe('signed_out')
    expect(await tokens.getAccessToken()).toBeNull()
    expect(await tokens.onUnauthorized('any')).toBeNull()
  })

  it('does not sign anyone out over a locked keychain', async () => {
    const { items, tokens, first } = await setup({ expiresIn: LIFETIME })
    const expired = jest.fn()
    tokens.onExpired(expired)
    items.locked = true
    expect(await tokens.restore()).toBe('unreadable')
    expect(await kindOf(tokens.getAccessToken())).toBe('unavailable')
    expect(await kindOf(tokens.onUnauthorized('any'))).toBe('unavailable')
    items.locked = false
    expect(await tokens.getAccessToken()).toBe(first.accessToken)
    expect(expired).not.toHaveBeenCalled()
  })

  it('reads the store once for everyone who asks at the start', async () => {
    const { items, tokens } = await setup({ expiresIn: LIFETIME })
    const read = jest.spyOn(items, 'getItem')
    await Promise.all([tokens.restore(), tokens.getAccessToken(), tokens.getAccessToken()])
    expect(read).toHaveBeenCalledTimes(1)
  })
})

describe('refreshing', () => {
  it('waits until under a minute is left', async () => {
    const enough = await setup({ expiresIn: MINUTE })
    expect(await enough.tokens.getAccessToken()).toBe(enough.first.accessToken)
    expect(enough.server.refreshes()).toBe(0)

    const short = await setup({ expiresIn: MINUTE - 1 })
    expect(await short.tokens.getAccessToken()).not.toBe(short.first.accessToken)
    expect(short.server.refreshes()).toBe(1)
  })

  it('happens once for 20 calls at the same time', async () => {
    const { tokens, server } = await setup()
    const answers = await Promise.all(Array.from({ length: 20 }, () => tokens.getAccessToken()))
    expect(new Set(answers).size).toBe(1)
    expect(server.accepts(answers[0]!)).toBe(true)
    expect(server.refreshes()).toBe(1)
  })

  it('happens once for two calls refused at the same time', async () => {
    const { tokens, server, first } = await setup({ expiresIn: LIFETIME })
    const answers = await Promise.all([
      tokens.onUnauthorized(first.accessToken),
      tokens.onUnauthorized(first.accessToken),
    ])
    expect(answers[0]).toBe(answers[1])
    expect(answers[0]).not.toBe(first.accessToken)
    expect(server.refreshes()).toBe(1)
  })

  it('answers a late refusal with the newer token it already has', async () => {
    const { tokens, server, first } = await setup({ expiresIn: LIFETIME })
    const renewed = await tokens.onUnauthorized(first.accessToken)
    expect(await tokens.onUnauthorized(first.accessToken)).toBe(renewed)
    expect(server.refreshes()).toBe(1)
  })

  it('happens again when the server refuses a token that came from a refresh', async () => {
    const { server, tokens, first } = await setup({ expiresIn: LIFETIME })
    const second = await tokens.onUnauthorized(first.accessToken)
    const third = await tokens.onUnauthorized(second!)
    expect(third).not.toBeNull()
    expect(third).not.toBe(second)
    expect(server.accepts(third!)).toBe(true)
    expect(server.refreshes()).toBe(2)
  })

  it('makes a call that starts meanwhile wait for the new token', async () => {
    const { tokens, first } = await setup({ expiresIn: LIFETIME })
    const refused = tokens.onUnauthorized(first.accessToken)
    const started = tokens.getAccessToken()
    expect(await started).toBe(await refused)
  })

  it('uses the newest refresh token each time', async () => {
    const { tokens, server } = await setup()
    for (let turn = 0; turn < 3; turn += 1) {
      const token = await tokens.getAccessToken()
      expect(server.accepts(token!)).toBe(true)
      jest.setSystemTime(Date.now() + LIFETIME)
    }
    expect(server.refreshes()).toBe(3)
    expect(server.liveSignIns()).toBe(1)
  })

  it('has the new tokens stored before anyone gets one', async () => {
    const { tokens, items, stored } = await setup()
    const setItem = items.setItem
    let finish = (): void => undefined
    items.setItem = async (key, value) => {
      await new Promise<void>((resolve) => {
        finish = resolve
      })
      await setItem(key, value)
    }
    const answered = jest.fn((token: string | null) => token)
    const call = tokens.getAccessToken().then(answered)
    await jest.advanceTimersByTimeAsync(0)
    expect(answered).not.toHaveBeenCalled()
    finish()
    await call
    expect(stored()).toMatchObject({ accessToken: answered.mock.calls[0]![0] })
  })
})

describe('when the new tokens cannot be stored', () => {
  it('uses them from memory, never the old ones, and stores them as soon as it can', async () => {
    const { tokens, items, server, first, stored } = await setup()
    await tokens.restore()
    items.locked = true
    const token = await tokens.getAccessToken()
    expect(server.accepts(token!)).toBe(true)
    expect(await tokens.getAccessToken()).toBe(token)
    expect(stored()).toMatchObject({ refreshToken: first.refreshToken })

    await jest.advanceTimersByTimeAsync(5_000)
    expect(stored()).toMatchObject({ refreshToken: first.refreshToken })
    items.locked = false
    await jest.advanceTimersByTimeAsync(5_000)
    expect(stored()).toMatchObject({ accessToken: token })
    expect(jest.getTimerCount()).toBe(0)

    jest.setSystemTime(Date.now() + LIFETIME)
    expect(await tokens.getAccessToken()).not.toBe(token)
    expect(server.liveSignIns()).toBe(1)
  })

  it('does not store again what a later save already stored', async () => {
    const { server, items, tokens } = await setup()
    await tokens.restore()
    items.locked = true
    await tokens.getAccessToken()
    items.locked = false
    await tokens.adopt({ ...server.signIn(), expiresAt: Date.now() + LIFETIME })
    await jest.advanceTimersByTimeAsync(0)
    const save = jest.spyOn(items, 'setItem')
    await jest.advanceTimersByTimeAsync(MINUTE)
    expect(save).not.toHaveBeenCalled()
  })

  it('stores only the newest when an older save is still waiting for its turn', async () => {
    const { tokens, items, stored } = await setup()
    await tokens.restore()
    items.locked = true
    await tokens.getAccessToken()
    jest.setSystemTime(Date.now() + LIFETIME)
    const newest = await tokens.getAccessToken()
    items.locked = false
    await jest.advanceTimersByTimeAsync(5_000)
    expect(stored()).toMatchObject({ accessToken: newest })
    expect(jest.getTimerCount()).toBe(0)
  })
})

describe('when the refresh fails', () => {
  it.each([
    ['no network', 'offline' as const],
    ['a 429', reply(429, { error: 'slow_down' }, { 'Retry-After': '60' })],
    ['a 503', reply(503, { error: 'temporarily_unavailable' })],
    ['a 500', reply(500, '<html>')],
    ['an answer nobody expects', reply(400, { error: 'invalid_request' })],
  ])('keeps the tokens after %s, and works the next time', async (_, mishap) => {
    const { tokens, server, first, stored } = await setup()
    const expired = jest.fn()
    tokens.onExpired(expired)
    server.next(mishap)
    const calls = [tokens.getAccessToken(), tokens.getAccessToken()]
    expect(await Promise.all(calls.map(kindOf))).toEqual(['unavailable', 'unavailable'])
    expect(server.refreshes()).toBe(1)
    expect(stored()).toMatchObject({ refreshToken: first.refreshToken })
    expect(expired).not.toHaveBeenCalled()
    expect(server.accepts((await tokens.getAccessToken())!)).toBe(true)
  })

  it('signs out when the server ended the sign-in, and says so once', async () => {
    const { tokens, server, items, first, start } = await setup()
    const expired = jest.fn()
    const gone = jest.fn()
    tokens.onExpired(expired)
    tokens.onExpired(gone)()
    await createOAuthClient({ fetch: server.fetch }).revoke(first.refreshToken)
    const answers = await Promise.all([tokens.getAccessToken(), tokens.getAccessToken()])
    expect(answers).toEqual([null, null])
    expect(await tokens.getAccessToken()).toBeNull()
    expect(expired).toHaveBeenCalledTimes(1)
    expect(gone).not.toHaveBeenCalled()
    expect(items.entries.size).toBe(0)
    expect(await start().restore()).toBe('signed_out')
  })

  it('answers only once the ended sign-in is off the phone', async () => {
    const { server, items, tokens } = await setup()
    const remove = items.removeItem
    let wipe!: () => void
    const wiped = new Promise<void>((resolve) => (wipe = resolve))
    items.removeItem = async (key) => {
      await wiped
      await remove(key)
    }
    server.next(reply(400, { error: 'invalid_grant' }))
    const settled = jest.fn()
    const call = tokens.getAccessToken().then(settled)
    await jest.advanceTimersByTimeAsync(0)
    expect(settled).not.toHaveBeenCalled()
    wipe()
    await call
    expect(settled).toHaveBeenCalledWith(null)
    expect(items.entries.size).toBe(0)
  })

  it('tells every listener and still answers when one of them throws', async () => {
    const { server, items, tokens, first } = await setup({ expiresIn: LIFETIME })
    tokens.onExpired(() => {
      throw new Error('screen')
    })
    const later = jest.fn()
    tokens.onExpired(later)
    server.next(reply(400, { error: 'invalid_grant' }))
    expect(await tokens.onUnauthorized(first.accessToken)).toBeNull()
    expect(later).toHaveBeenCalledTimes(1)
    expect(items.entries.size).toBe(0)
  })

  it('signs out after a crash between the rotation and the save, without a loop', async () => {
    const { server, items, start } = await setup()
    const setItem = items.setItem
    items.setItem = () => new Promise(() => undefined)
    void start().getAccessToken()
    await jest.advanceTimersByTimeAsync(0)
    expect(server.refreshes()).toBe(1)

    items.setItem = setItem
    const tokens = start()
    const expired = jest.fn()
    tokens.onExpired(expired)
    expect(await tokens.restore()).toBe('signed_in')
    expect(await tokens.getAccessToken()).toBeNull()
    expect(await tokens.getAccessToken()).toBeNull()
    expect(expired).toHaveBeenCalledTimes(1)
    expect(server.refreshes()).toBe(2)
    expect(server.liveSignIns()).toBe(0)
  })

  it('reads a refresh whose answer never came as offline first, then as ended', async () => {
    const { tokens, server } = await setup()
    server.next('silent')
    const call = kindOf(tokens.getAccessToken())
    await jest.advanceTimersByTimeAsync(15_000)
    expect(await call).toBe('unavailable')
    expect(await tokens.getAccessToken()).toBeNull()
    expect(server.refreshes()).toBe(2)
  })
})

describe('ending', () => {
  it('stops handing out tokens, wipes them and names the one to revoke', async () => {
    const { tokens, first, items } = await setup({ expiresIn: LIFETIME })
    const { newest, stored } = await tokens.end()
    expect(await tokens.getAccessToken()).toBeNull()
    expect(await newest).toEqual({ kind: 'token', refreshToken: first.refreshToken })
    expect(await stored).toBe(true)
    expect(items.entries.size).toBe(0)
  })

  it('has nothing to revoke when signed out, and cannot know with a locked keychain', async () => {
    const out = await setup()
    out.items.entries.clear()
    expect(await (await out.tokens.end()).newest).toEqual({ kind: 'none' })

    const locked = await setup()
    locked.items.locked = true
    const { newest, stored } = await locked.tokens.end()
    expect(await newest).toEqual({ kind: 'unreadable' })
    expect(await stored).toBe(false)
    expect(await locked.tokens.getAccessToken()).toBeNull()
    locked.items.locked = false
    await jest.advanceTimersByTimeAsync(5_000)
    expect(locked.items.entries.size).toBe(0)
  })

  it('during a refresh: the session stays ended and the new token is the one to revoke', async () => {
    const { tokens, server, items, first } = await setup()
    const release = server.holdAnswers()
    const call = tokens.getAccessToken()
    await jest.advanceTimersByTimeAsync(0)
    expect(server.refreshes()).toBe(1)

    const { newest } = await tokens.end()
    expect(await tokens.getAccessToken()).toBeNull()
    release()
    expect(await call).toBeNull()
    const last = await newest
    if (last.kind !== 'token') throw new Error('no token')
    expect(last.refreshToken).not.toBe(first.refreshToken)
    expect(await tokens.restore()).toBe('signed_out')
    expect(items.entries.size).toBe(0)
  })

  it('while the new tokens are being saved: nothing is left in the store', async () => {
    const { tokens, items } = await setup()
    const setItem = items.setItem
    let finish = (): void => undefined
    items.setItem = async (key, value) => {
      await new Promise<void>((resolve) => {
        finish = resolve
      })
      await setItem(key, value)
    }
    const call = tokens.getAccessToken()
    await jest.advanceTimersByTimeAsync(0)
    const { stored } = await tokens.end()
    finish()
    expect(await call).toBeNull()
    expect(await stored).toBe(true)
    expect(items.entries.size).toBe(0)
  })

  it('during a refresh that fails: the old token is the one to revoke', async () => {
    const { tokens, server, first } = await setup()
    const expired = jest.fn()
    tokens.onExpired(expired)
    server.next('lost')
    const call = kindOf(tokens.getAccessToken())
    const { newest } = await tokens.end()
    expect(await call).toBe('unavailable')
    expect(await newest).toEqual({ kind: 'token', refreshToken: first.refreshToken })

    const refused = await setup()
    refused.tokens.onExpired(expired)
    refused.server.next(reply(400, { error: 'invalid_grant' }))
    const answer = refused.tokens.getAccessToken()
    await refused.tokens.end()
    expect(await answer).toBeNull()
    expect(expired).not.toHaveBeenCalled()
  })

  it('wins over a second read that began while the first one failed', async () => {
    const { items, tokens } = await setup({ expiresIn: LIFETIME })
    const read = items.getItem
    items.getItem = async (key) => {
      items.getItem = read
      return Promise.reject(new Error(`locked ${key}`))
    }
    const call = tokens.getAccessToken().catch(() => tokens.getAccessToken())
    await tokens.end()
    expect(await call).toBeNull()
    expect(await tokens.getAccessToken()).toBeNull()
  })

  it('wins over a start that is still reading', async () => {
    const { tokens, items } = await setup({ expiresIn: LIFETIME })
    const next = { accessToken: 'n', refreshToken: 'm', expiresAt: Date.now() + LIFETIME }
    const [, , token] = await Promise.all([
      tokens.adopt(next),
      tokens.restore(),
      tokens.getAccessToken(),
    ])
    expect(token).not.toBeNull()
    expect(await tokens.getAccessToken()).toBe('n')
    expect(items.entries.size).toBe(1)
  })
})

describe('at the same moment', () => {
  it.each(['ending first', 'the call first'])(
    'a call and an end: the token to revoke is the newest one (%s)',
    async (order) => {
      const { tokens, server } = await setup()
      await tokens.restore()
      const early = order === 'ending first' ? null : tokens.getAccessToken()
      const ending = tokens.end()
      const late = tokens.getAccessToken()
      const { newest } = await ending
      expect(await early).toBeNull()
      expect(await late).toBeNull()
      const last = await newest
      // The fake numbers its pairs: whether or not a refresh went out, this names the last one.
      const refreshToken = `refresh-${1 + server.refreshes()}`
      expect(last).toEqual({ kind: 'token', refreshToken })
    },
  )

  it('two sign-ins: the first is named as the one the second replaced', async () => {
    const { tokens, server, first } = await setup()
    await tokens.restore()
    const [one, two] = [server.signIn(), server.signIn()]
    const expiresAt = Date.now() + LIFETIME
    const ended = await Promise.all([
      tokens.adopt({ ...one, expiresAt }),
      tokens.adopt({ ...two, expiresAt }),
    ])
    expect(await Promise.all(ended.map(({ newest }) => newest))).toEqual([
      { kind: 'token', refreshToken: first.refreshToken },
      { kind: 'token', refreshToken: one.refreshToken },
    ])
    expect(await tokens.getAccessToken()).toBe(two.accessToken)
  })
})

describe('signing in', () => {
  it('stores the new tokens and names the ones they replace', async () => {
    const { tokens, server, first, stored } = await setup({ expiresIn: LIFETIME })
    const second = { ...server.signIn(), expiresAt: Date.now() + LIFETIME }
    const replaced = await tokens.adopt(second)
    expect(await replaced.stored).toBe(true)
    expect(await replaced.newest).toEqual({ kind: 'token', refreshToken: first.refreshToken })
    expect(await tokens.getAccessToken()).toBe(second.accessToken)
    expect(stored()).toMatchObject(second)
  })

  it('gives a call of the person before no token of the new one', async () => {
    const { tokens, server, first } = await setup({ expiresIn: LIFETIME })
    await tokens.end()
    await tokens.adopt({ ...server.signIn(), expiresAt: Date.now() + LIFETIME })
    expect(await tokens.onUnauthorized(first.accessToken)).toBeNull()
    expect(server.refreshes()).toBe(0)
  })
})

describe('the mark that tells whether an answer is still wanted', () => {
  it('lasts through the start and a refresh', async () => {
    const { tokens } = await setup()
    const mark = tokens.mark()
    expect(await tokens.restore()).toBe('signed_in')
    await tokens.getAccessToken()
    expect(tokens.isCurrent(mark)).toBe(true)
  })

  it('is over once another person signed in, and once they signed out', async () => {
    const { tokens, server } = await setup()
    const first = tokens.mark()
    await tokens.adopt({ ...server.signIn(), expiresAt: Date.now() + LIFETIME })
    expect(tokens.isCurrent(first)).toBe(false)
    const second = tokens.mark()
    expect(tokens.isCurrent(second)).toBe(true)
    await tokens.end()
    expect(tokens.isCurrent(second)).toBe(false)
    expect(tokens.isCurrent(tokens.mark())).toBe(true)
  })

  it('is over when the server ended the sign-in, before anyone hears of it', async () => {
    const { tokens, server } = await setup()
    const mark = tokens.mark()
    const heard = jest.fn(() => tokens.isCurrent(mark))
    tokens.onExpired(heard)
    server.next(reply(400, { error: 'invalid_grant' }))
    await tokens.getAccessToken()
    expect(heard).toHaveReturnedWith(false)
  })
})

it('serves the API client: refused calls are repeated with one new token', async () => {
  const { tokens, server } = await setup({ expiresIn: LIFETIME })
  let refused = 0
  const client = createApiClient({
    baseUrl: API_BASE_URL,
    fetch: async (_, { headers }) => {
      if (headers.Authorization !== 'Bearer access-1') return reply(200, PROFILE)
      refused += 1
      return reply(401, { error: { code: 'unauthorized', message: 'x' } })
    },
    getAccessToken: tokens.getAccessToken,
    onUnauthorized: tokens.onUnauthorized,
  })
  const answers = await Promise.all([client.getProfile(), client.getProfile()])
  expect(answers).toEqual([
    { ok: true, data: PROFILE },
    { ok: true, data: PROFILE },
  ])
  expect(refused).toBe(2)
  expect(server.refreshes()).toBe(1)
})

it('says nothing about a token when it fails', async () => {
  const { tokens, server, first } = await setup()
  server.next('offline')
  const error = await tokens.getAccessToken().catch((thrown: unknown) => thrown)
  const text = `${String(error)} ${JSON.stringify(error)} ${(error as Error).stack}`
  expect(text).not.toContain(first.refreshToken)
  expect((error as Error).cause).toBeUndefined()
})
