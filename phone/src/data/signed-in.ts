/**
 * What a signed-in person's data needs: the API with their tokens, and the storage for their week.
 * Both belong to one sign-in. Once it is over, no answer of it is shown and nothing more is kept.
 */
import { Platform } from 'react-native'

import { createApiClient } from '@/api/client'
import type { FetchLike } from '@/api/transport'
import { getPhoneAuth, type PhoneAuth } from '@/auth/phone-auth'
import { createQueue } from '@/auth/queue'
import { API_BASE_URL } from '@/config'
import { createAsyncStorageStore, type KeyValueStore } from '@/storage/key-value'
import { createWeekCache } from '@/storage/week-cache'

import { createLiveSource, type CybondSource } from './source'

export interface SignedInData {
  readonly source: CybondSource
  readonly store: KeyValueStore
}

export interface SignedIn {
  readonly auth: PhoneAuth
  /** For whoever is signed in now. The next sign-in needs its own. */
  readonly openData: () => SignedInData
  /** Removes the kept week, after any save that had begun. Rejects when it stays behind. */
  readonly clearData: () => Promise<void>
}

export interface SignedInOptions {
  readonly auth: PhoneAuth
  readonly store: KeyValueStore
  readonly fetch: FetchLike
}

export function createSignedIn({ auth, store, fetch }: SignedInOptions): SignedIn {
  const inTurn = createQueue()
  const client = createApiClient({
    baseUrl: API_BASE_URL,
    fetch,
    getAccessToken: () => auth.tokens.getAccessToken(),
    onUnauthorized: (failedToken) => auth.tokens.onUnauthorized(failedToken),
  })

  return {
    auth,
    openData() {
      const mark = auth.session.mark()
      const isOpen = (): boolean => auth.session.isCurrent(mark)
      return {
        source: createLiveSource(client, isOpen),
        store: {
          async getItem(key) {
            const text = await store.getItem(key)
            return isOpen() ? text : null
          },
          setItem: (key, value) =>
            inTurn(async () => {
              if (isOpen()) await store.setItem(key, value)
            }),
          removeItem: (key) => inTurn(() => store.removeItem(key)),
        },
      }
    },
    clearData: () => inTurn(() => createWeekCache(store, 'live').clear()),
  }
}

let signedIn: SignedIn | null = null

/** One for the whole app. Null in a browser, which has no safe place for the tokens. */
export function getSignedIn(): SignedIn | null {
  if (Platform.OS === 'web') return null
  return (signedIn ??= createSignedIn({
    auth: getPhoneAuth(),
    store: createAsyncStorageStore(),
    fetch: (url, init) => fetch(url, init),
  }))
}
