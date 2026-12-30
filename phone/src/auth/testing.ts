/**
 * For tests only: a token server with the real one's rules (src/server/oauth). Codes work once and
 * only with their verifier; every refresh replaces both tokens; a replaced refresh token that
 * comes back ends the whole sign-in, with no grace window; a revoke ends the whole sign-in.
 */
import type { FetchLike, FetchResponse } from '@/api/transport'
import type { KeyValueStore } from '@/storage/key-value'

import type { PkceCrypto } from './attempts'
import { CLIENT_ID, REDIRECT_URI, REVOKE_URL, TOKEN_URL } from './oauth'

const ACCESS_SECONDS = 1_800
const FORM = 'application/x-www-form-urlencoded'
const VERIFIER = /^[A-Za-z0-9._~-]{43,128}$/

/**
 * What happens to the next request. `offline`: it never arrives. `lost`: the server does it and
 * the answer never arrives. `silent`: the same, and nothing says so until the caller gives up.
 */
export type Mishap = 'offline' | 'lost' | 'silent' | FetchResponse

interface Family {
  live: boolean
  current: { access: string; refresh: string } | null
}

export interface FakeTokenServer {
  readonly fetch: FetchLike
  /** The bodies received, in order, by endpoint. */
  readonly received: { readonly url: string; readonly form: ReadonlyMap<string, string> }[]
  /** How many refreshes arrived. */
  refreshes(): number
  /** A code, as the consent page hands it out. */
  issueCode(challenge: string): string
  /** The tokens of a new sign-in, without the browser. */
  signIn(): { readonly accessToken: string; readonly refreshToken: string }
  /** Whether the API would take this access token. */
  accepts(accessToken: string): boolean
  /** How many sign-ins still work. */
  liveSignIns(): number
  next(mishap: Mishap): void
  /** Requests are done on arrival, and answered only after the returned function is called. */
  holdAnswers(): () => void
}

export function reply(
  status: number,
  body: unknown = '',
  headers: Record<string, string> = {},
): FetchResponse {
  return {
    status,
    headers: { get: (name) => headers[name] ?? null },
    text: () => later(() => (typeof body === 'string' ? body : JSON.stringify(body))),
  }
}

/** Does it at once and answers later, also when it throws. */
const later = <T>(job: () => T): Promise<T> => new Promise((resolve) => resolve(job()))

interface NodeHash {
  update(text: string): NodeHash
  digest(encoding: 'base64' | 'base64url'): string
}

// Node's types stay out of the project: they would describe globals a phone does not have.
const nodeCrypto = jest.requireActual<{ createHash(name: string): NodeHash }>('node:crypto')

export const sha256 = (text: string, encoding: 'base64' | 'base64url'): string =>
  nodeCrypto.createHash('sha256').update(text).digest(encoding)

export function createFakeTokenServer(): FakeTokenServer {
  const families = new Map<string, Family>()
  const codes = new Map<string, { readonly challenge: string; used: Family | null }>()
  const mishaps: Mishap[] = []
  const received: FakeTokenServer['received'] = []
  let minted = 0
  let gate: Promise<void> = Promise.resolve()

  function mint(family: Family): { access: string; refresh: string } {
    minted += 1
    const pair = { access: `access-${minted}`, refresh: `refresh-${minted}` }
    family.current = pair
    families.set(pair.access, family).set(pair.refresh, family)
    return pair
  }

  function issued(family: Family): FetchResponse {
    const pair = mint(family)
    return reply(200, {
      access_token: pair.access,
      token_type: 'Bearer',
      expires_in: ACCESS_SECONDS,
      refresh_token: pair.refresh,
      scope: 'app:use',
    })
  }

  const refused = (error: string): FetchResponse => reply(400, { error })

  function exchange(form: ReadonlyMap<string, string>): FetchResponse {
    const code = codes.get(form.get('code') ?? '')
    if (code === undefined) return refused('invalid_grant')
    if (code.used !== null) {
      code.used.live = false
      return refused('invalid_grant')
    }
    const family: Family = { live: true, current: null }
    code.used = family
    const verifier = form.get('code_verifier') ?? ''
    const matches = VERIFIER.test(verifier) && sha256(verifier, 'base64url') === code.challenge
    return matches && form.get('redirect_uri') === REDIRECT_URI
      ? issued(family)
      : refused('invalid_grant')
  }

  function refresh(form: ReadonlyMap<string, string>): FetchResponse {
    const token = form.get('refresh_token') ?? ''
    const family = families.get(token)
    if (family?.live !== true) return refused('invalid_grant')
    if (family.current?.refresh !== token) {
      family.live = false
      return refused('invalid_grant')
    }
    return issued(family)
  }

  function handle(url: string, form: ReadonlyMap<string, string>): FetchResponse {
    if (form.get('client_id') !== CLIENT_ID) return refused('invalid_request')
    if (url === REVOKE_URL) {
      const family = families.get(form.get('token') ?? '')
      if (family) family.live = false
      return reply(200)
    }
    return form.get('grant_type') === 'refresh_token' ? refresh(form) : exchange(form)
  }

  return {
    received,
    fetch: async (url, init) => {
      const form = new Map(new URLSearchParams(init.body))
      const pairs = [...new URLSearchParams(init.body)].length
      if (init.method !== 'POST' || ![TOKEN_URL, REVOKE_URL].includes(url)) {
        throw new Error('The app called something else')
      }
      if (init.headers['Content-Type'] !== FORM || form.size !== pairs) {
        return refused('invalid_request')
      }
      received.push({ url, form })
      const mishap = mishaps.shift()
      if (mishap === 'offline') throw new TypeError('Network request failed')
      if (typeof mishap === 'object') return mishap
      const answer = handle(url, form)
      if (mishap === 'lost') throw new TypeError('Network request failed')
      if (mishap === 'silent') {
        return new Promise((_resolve, reject) => {
          init.signal.addEventListener('abort', () => reject(new Error('Aborted')))
        })
      }
      await gate
      return answer
    },
    refreshes: () =>
      received.filter(({ form }) => form.get('grant_type') === 'refresh_token').length,
    issueCode(challenge) {
      const code = `code-${codes.size + 1}`
      codes.set(code, { challenge, used: null })
      return code
    },
    signIn() {
      const pair = mint({ live: true, current: null })
      return { accessToken: pair.access, refreshToken: pair.refresh }
    },
    accepts: (accessToken) => families.get(accessToken)?.live === true,
    liveSignIns: () => new Set([...families.values()].filter(({ live }) => live)).size,
    next: (mishap) => void mishaps.push(mishap),
    holdAnswers() {
      let release!: () => void
      gate = new Promise((resolve) => {
        release = resolve
      })
      return release
    },
  }
}

/** The phone's own cryptography, done by Node. Each draw differs. */
export function createTestCrypto(): PkceCrypto {
  let draws = 0
  return {
    randomBytes: (count) =>
      later(() => {
        draws += 1
        return new Uint8Array(count).fill(draws)
      }),
    sha256Base64: (text) => later(() => sha256(text, 'base64')),
  }
}

export interface BreakableStore extends KeyValueStore {
  readonly entries: Map<string, string>
  /** While true every call rejects, as a locked keychain does. */
  locked: boolean
}

export function createBreakableStore(): BreakableStore {
  const entries = new Map<string, string>()
  const open = (): void => {
    if (store.locked) throw new Error('User interaction is not allowed.')
  }
  const store: BreakableStore = {
    entries,
    locked: false,
    getItem: (key) =>
      later(() => {
        open()
        return entries.get(key) ?? null
      }),
    setItem: (key, value) =>
      later(() => {
        open()
        entries.set(key, value)
      }),
    removeItem: (key) =>
      later(() => {
        open()
        entries.delete(key)
      }),
  }
  return store
}
