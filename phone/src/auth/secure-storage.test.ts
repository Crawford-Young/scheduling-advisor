import * as SecureStore from 'expo-secure-store'

import { ANSWER_LIMIT_MS, createMemoryStore } from '@/storage/key-value'

import { createInstallBoundStore, createKeychainStore } from './secure-storage'
import { createBreakableStore } from './testing'
import { createTokenStore } from './token-store'
import { createTokens } from './tokens'

jest.mock('expo-secure-store', () => ({
  AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY: 1,
  getItemAsync: jest.fn(async () => 'kept'),
  setItemAsync: jest.fn(async () => undefined),
  deleteItemAsync: jest.fn(async () => undefined),
}))

it('keeps items on this device only, readable after the first unlock', async () => {
  const store = createKeychainStore()
  const options = { keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY }
  await store.setItem('a', '1')
  expect(SecureStore.setItemAsync).toHaveBeenCalledWith('a', '1', options)
  expect(await store.getItem('a')).toBe('kept')
  expect(SecureStore.getItemAsync).toHaveBeenCalledWith('a', options)
  await store.removeItem('a')
  expect(SecureStore.deleteItemAsync).toHaveBeenCalledWith('a', options)
})

describe('a keychain that does not answer', () => {
  const never = (): Promise<never> => new Promise(() => undefined)
  const TOKENS = { accessToken: 'made-up-a', refreshToken: 'made-up-r', expiresAt: 0 }
  const makeTokens = () =>
    createTokens({
      store: createTokenStore(createKeychainStore()),
      oauth: { refresh: jest.fn<never, never>() },
    })

  beforeEach(() => jest.useFakeTimers())
  afterEach(() => jest.useRealTimers())

  it('fails that read of the sign-in, and is asked anew by the next one', async () => {
    jest.mocked(SecureStore.getItemAsync).mockImplementationOnce(never)
    const tokens = makeTokens()
    const first = tokens.restore()
    await jest.advanceTimersByTimeAsync(ANSWER_LIMIT_MS)
    expect(await first).toBe('unreadable')

    const kept = JSON.stringify({ version: 1, ...TOKENS })
    jest.mocked(SecureStore.getItemAsync).mockResolvedValueOnce(kept)
    expect(await tokens.restore()).toBe('signed_in')
  })

  it('does not hold up a new sign-in', async () => {
    jest.mocked(SecureStore.getItemAsync).mockImplementationOnce(never)
    jest.mocked(SecureStore.setItemAsync).mockImplementationOnce(never)
    const ended = makeTokens().adopt(TOKENS)
    await jest.advanceTimersByTimeAsync(2 * ANSWER_LIMIT_MS)
    expect(await (await ended).stored).toBe(false)
  })
})

describe('bound to the install', () => {
  function setup() {
    const secure = createBreakableStore()
    const plain = createBreakableStore()
    const open = () => createInstallBoundStore({ secure, plain, keys: ['a', 'b'] })
    return { secure, plain, open }
  }

  it('wipes what an earlier install left, once', async () => {
    const { secure, open } = setup()
    secure.entries.set('a', 'old').set('b', 'old')
    const store = open()
    expect(await Promise.all([store.getItem('a'), store.getItem('b')])).toEqual([null, null])
    expect(secure.entries.size).toBe(0)
    await store.setItem('a', 'new')
    await store.setItem('b', 'new')
    await store.removeItem('b')
    expect(await store.getItem('a')).toBe('new')
    expect(await open().getItem('a')).toBe('new')
    expect(secure.entries.has('b')).toBe(false)
  })

  it('keeps everything when it cannot tell whether the install is new', async () => {
    const { secure, plain, open } = setup()
    await open().setItem('a', 'kept')
    plain.locked = true
    const store = open()
    await expect(store.getItem('a')).rejects.toThrow()
    expect(secure.entries.get('a')).toBe('kept')
    plain.locked = false
    expect(await store.getItem('a')).toBe('kept')
  })

  it('never keeps an item that the next start would take for a leftover', async () => {
    const { secure, plain, open } = setup()
    plain.setItem = () => Promise.reject(new Error('disk full'))
    await expect(open().setItem('a', 'new')).rejects.toThrow()
    expect(secure.entries.size).toBe(0)
  })

  it('tries the wipe again when the keychain was locked', async () => {
    const secure = createBreakableStore()
    secure.entries.set('a', 'old')
    secure.locked = true
    const store = createInstallBoundStore({ secure, plain: createMemoryStore(), keys: ['a'] })
    await expect(store.getItem('a')).rejects.toThrow()
    secure.locked = false
    expect(await store.getItem('a')).toBeNull()
  })
})
