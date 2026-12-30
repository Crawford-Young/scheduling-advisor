/**
 * The sign-in under way in the browser. It is stored, because Android may close the app while the
 * browser is in front, and it can be claimed once: on Android the redirect reaches the app twice,
 * and a code sent twice makes the server end the sign-in it belongs to.
 */
import { z } from 'zod'

import type { KeyValueStore } from '@/storage/key-value'

import { createQueue } from './queue'

export const ATTEMPT_KEY = 'cybond.sign-in-attempt'

const LASTS_MS = 600_000
/** 256 bits. In hex that is 64 characters, inside the 43 to 128 a verifier may have. */
const SECRET_BYTES = 32

export interface PkceCrypto {
  randomBytes(count: number): Promise<Uint8Array>
  sha256Base64(text: string): Promise<string>
}

export type Claim =
  | { readonly kind: 'claimed'; readonly verifier: string }
  /** Nothing is pending: there never was, the other path was first, or it ran out long ago. */
  | { readonly kind: 'none' }
  /** One is pending, and this isn't its answer. It stays, so a foreign link can't spoil it. */
  | { readonly kind: 'other_state' }
  /** Its own answer, too late. */
  | { readonly kind: 'expired' }
  | { readonly kind: 'unreadable' }

export interface Attempts {
  /** Replaces the one before. Rejects when it can't be stored. */
  begin(): Promise<{ readonly state: string; readonly challenge: string }>
  /** Hands out the verifier once, to whoever brings the right state first. Never rejects. */
  claim(state: string | null): Promise<Claim>
  /** Never rejects: what is left behind runs out by itself. */
  clear(): Promise<void>
}

export interface AttemptsOptions {
  readonly items: KeyValueStore
  readonly crypto: PkceCrypto
  readonly now?: () => number
}

const attemptSchema = z.object({
  state: z.string().min(1),
  verifier: z.string().min(1),
  startedAt: z.number(),
})

function parse(text: string | null): z.output<typeof attemptSchema> | null {
  try {
    return attemptSchema.parse(JSON.parse(text ?? 'null'))
  } catch {
    return null
  }
}

const hex = (bytes: Uint8Array): string =>
  [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('')

const base64Url = (base64: string): string =>
  base64.replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '')

export function createAttempts(options: AttemptsOptions): Attempts {
  const { items, crypto, now = Date.now } = options
  // One at a time, so that two claims can't both read the attempt before either removes it.
  const inTurn = createQueue()

  async function claim(state: string | null): Promise<Claim> {
    const attempt = parse(await items.getItem(ATTEMPT_KEY))
    if (attempt === null) return { kind: 'none' }
    const isOurs = attempt.state === state
    const age = now() - attempt.startedAt
    const isOver = age < 0 || age > LASTS_MS
    if (!isOurs && !isOver) return { kind: 'other_state' }
    // Removed before anyone uses it: if that fails, nobody does.
    await items.removeItem(ATTEMPT_KEY)
    if (!isOver) return { kind: 'claimed', verifier: attempt.verifier }
    return { kind: isOurs ? 'expired' : 'none' }
  }

  return {
    begin: () =>
      inTurn(async () => {
        const state = hex(await crypto.randomBytes(SECRET_BYTES))
        const verifier = hex(await crypto.randomBytes(SECRET_BYTES))
        const challenge = base64Url(await crypto.sha256Base64(verifier))
        await items.setItem(ATTEMPT_KEY, JSON.stringify({ state, verifier, startedAt: now() }))
        return { state, challenge }
      }),
    claim: (state) => inTurn(() => claim(state)).catch(() => ({ kind: 'unreadable' })),
    clear: () => inTurn(() => items.removeItem(ATTEMPT_KEY)).catch(() => undefined),
  }
}
