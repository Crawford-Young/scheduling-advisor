/** The sign-in wired to the phone: its keychain, its browser, its network. */
import * as Crypto from 'expo-crypto'
import * as WebBrowser from 'expo-web-browser'
import { Platform } from 'react-native'

import { phoneFetch } from '@/api/phone-fetch'
import { createAsyncStorageStore } from '@/storage/key-value'

import { ATTEMPT_KEY, createAttempts } from './attempts'
import { createOAuthClient } from './oauth'
import { createInstallBoundStore, createKeychainStore } from './secure-storage'
import { createSession, type AuthSession } from './session'
import { createTokenStore, TOKENS_KEY } from './token-store'
import { createTokens, type Tokens } from './tokens'

export interface PhoneAuth {
  readonly session: AuthSession
  readonly tokens: Pick<Tokens, 'getAccessToken' | 'onUnauthorized' | 'onExpired'>
}

let phoneAuth: PhoneAuth | null = null

function create(): PhoneAuth {
  const items = createInstallBoundStore({
    secure: createKeychainStore(),
    plain: createAsyncStorageStore(),
    keys: [TOKENS_KEY, ATTEMPT_KEY],
  })
  const oauth = createOAuthClient({ fetch: phoneFetch })
  const tokens = createTokens({ store: createTokenStore(items), oauth })
  const attempts = createAttempts({
    items,
    crypto: {
      // Not `getRandomBytes`: that one falls back to Math.random under a remote debugger.
      randomBytes: Crypto.getRandomBytesAsync,
      sha256Base64: (text) =>
        Crypto.digestStringAsync(Crypto.CryptoDigestAlgorithm.SHA256, text, {
          encoding: Crypto.CryptoEncoding.BASE64,
        }),
    },
  })
  const openBrowser = (
    url: string,
    redirectUri: string,
  ): Promise<WebBrowser.WebBrowserAuthSessionResult> =>
    WebBrowser.openAuthSessionAsync(url, redirectUri)
  const browserTakesAnyLink = Platform.OS === 'android'
  const session = createSession({ tokens, attempts, oauth, openBrowser, browserTakesAnyLink })
  return { session, tokens }
}

/** One for the whole app: two would refresh side by side, which ends the sign-in. */
export function getPhoneAuth(): PhoneAuth {
  return (phoneAuth ??= create())
}
