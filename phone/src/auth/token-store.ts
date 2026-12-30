/** The tokens at rest: one item in the phone's secure storage. */
import { z } from 'zod'

import type { KeyValueStore } from '@/storage/key-value'

export const TOKENS_KEY = 'cybond.tokens'

/** Raise when the stored shape changes: older tokens then read as none. */
const VERSION = 1

export interface TokenSet {
  readonly accessToken: string
  readonly refreshToken: string
  /** By the phone's clock, in ms. */
  readonly expiresAt: number
}

export type StoredTokens =
  | { readonly kind: 'tokens'; readonly tokens: TokenSet }
  | { readonly kind: 'none' }
  /** Something may be there: the keychain is locked or failed. Not a reason to sign out. */
  | { readonly kind: 'unreadable' }

/** No call rejects, so no text of a storage error travels on. */
export interface TokenStore {
  read(): Promise<StoredTokens>
  /** Whether the tokens are stored. */
  save(tokens: TokenSet): Promise<boolean>
  /** Whether nothing is stored any more. */
  clear(): Promise<boolean>
}

const storedSchema = z.object({
  version: z.literal(VERSION),
  accessToken: z.string().min(1),
  refreshToken: z.string().min(1),
  expiresAt: z.number(),
})

function parse(text: string): StoredTokens {
  try {
    const { accessToken, refreshToken, expiresAt } = storedSchema.parse(JSON.parse(text))
    return { kind: 'tokens', tokens: { accessToken, refreshToken, expiresAt } }
  } catch {
    // Readable and not ours to use: waiting would not make it better.
    return { kind: 'none' }
  }
}

const succeeds = (call: Promise<void>): Promise<boolean> =>
  call.then(
    () => true,
    () => false,
  )

export function createTokenStore(items: KeyValueStore): TokenStore {
  return {
    async read() {
      try {
        const text = await items.getItem(TOKENS_KEY)
        return text === null ? { kind: 'none' } : parse(text)
      } catch {
        return { kind: 'unreadable' }
      }
    },
    save: ({ accessToken, refreshToken, expiresAt }) =>
      succeeds(
        items.setItem(
          TOKENS_KEY,
          JSON.stringify({ version: VERSION, accessToken, refreshToken, expiresAt }),
        ),
      ),
    clear: () => succeeds(items.removeItem(TOKENS_KEY)),
  }
}
