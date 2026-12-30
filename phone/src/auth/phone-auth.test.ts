import AsyncStorage from '@react-native-async-storage/async-storage'
import * as SecureStore from 'expo-secure-store'
import * as WebBrowser from 'expo-web-browser'
import { fetch } from 'expo/fetch'
import type * as ReactNative from 'react-native'

import { ISSUER, REDIRECT_URI } from './oauth'
import { getPhoneAuth } from './phone-auth'
import { createFakeTokenServer } from './testing'

const mockItems = new Map<string, string>()

jest.mock('expo/fetch', () => ({ fetch: jest.fn() }))
jest.mock('expo-secure-store', () => ({
  AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY: 1,
  getItemAsync: jest.fn(async (key: string) => mockItems.get(key) ?? null),
  setItemAsync: jest.fn(async (key: string, value: string) => void mockItems.set(key, value)),
  deleteItemAsync: jest.fn(async (key: string) => void mockItems.delete(key)),
}))
jest.mock('expo-web-browser', () => ({ openAuthSessionAsync: jest.fn() }))
jest.mock('expo-crypto', () => ({
  CryptoDigestAlgorithm: { SHA256: 'SHA-256' },
  CryptoEncoding: { BASE64: 'base64' },
  getRandomBytesAsync: jest.fn(async (count: number) => new Uint8Array(count).fill(7)),
  digestStringAsync: jest.fn(
    async (_: string, text: string, { encoding }: { encoding: 'base64' }) =>
      jest.requireActual<typeof import('./testing')>('./testing').sha256(text, encoding),
  ),
}))

it.each([
  ['android', 'ignored'],
  ['ios', 'try_again'],
] as const)('takes a link from another app on %s for: %s', async (os, kind) => {
  const foreign = { type: 'success', url: `${REDIRECT_URI}?code=made-up` } as const
  let auth!: ReturnType<typeof getPhoneAuth>
  jest.isolateModules(() => {
    // Its own copies: what the app imports in here is not what this file imported.
    jest.replaceProperty(jest.requireActual<typeof ReactNative>('react-native').Platform, 'OS', os)
    const browser = jest.requireMock<typeof WebBrowser>('expo-web-browser')
    jest.mocked(browser.openAuthSessionAsync).mockResolvedValue(foreign)
    auth = jest.requireActual<typeof import('./phone-auth')>('./phone-auth').getPhoneAuth()
  })
  expect(await auth.session.signIn({ clearCaches: async () => undefined })).toEqual({ kind })
  await AsyncStorage.clear()
  mockItems.clear()
  jest.restoreAllMocks()
})

it('is one for the whole app, wired to the phone', async () => {
  const server = createFakeTokenServer()
  jest.mocked(fetch).mockImplementation(
    // The fake answers the part of a response that the app reads.
    server.fetch as unknown as typeof fetch,
  )
  jest.mocked(WebBrowser.openAuthSessionAsync).mockImplementation(async (url) => {
    const { searchParams } = new URL(url)
    const answer = new URLSearchParams({
      code: server.issueCode(searchParams.get('code_challenge')!),
      state: searchParams.get('state')!,
      iss: ISSUER,
    })
    return { type: 'success', url: `${REDIRECT_URI}?${answer.toString()}` }
  })
  mockItems.set('cybond.tokens', 'left by an earlier install')
  mockItems.set('cybond.sign-in-attempt', 'left by an earlier install')

  const auth = getPhoneAuth()
  expect(getPhoneAuth()).toBe(auth)
  expect(await auth.session.restore()).toBe('signed_out')
  expect(mockItems.size).toBe(0)
  expect(await AsyncStorage.getAllKeys()).toHaveLength(1)

  const clearCaches = async () => undefined
  expect(await auth.session.signIn({ clearCaches })).toEqual({ kind: 'signed_in' })
  expect(WebBrowser.openAuthSessionAsync).toHaveBeenCalledWith(expect.any(String), REDIRECT_URI)
  expect(server.accepts((await auth.tokens.getAccessToken())!)).toBe(true)
  expect(SecureStore.setItemAsync).toHaveBeenLastCalledWith('cybond.tokens', expect.any(String), {
    keychainAccessible: 1,
  })
})
