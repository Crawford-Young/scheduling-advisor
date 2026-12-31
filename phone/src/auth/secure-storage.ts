/** The phone's keychain (iOS) or keystore (Android) as a small text store. */
import * as SecureStore from 'expo-secure-store'

import { createLimitedStore, type KeyValueStore } from '@/storage/key-value'

const INSTALL_KEY = 'cybond.installed'

/**
 * Items stay on this device (no backup, no move to a new phone) and can be read while the screen
 * is locked, once the phone was unlocked after it started. Before that every call rejects.
 * A call that is never answered rejects too, or each later one would wait behind it for ever.
 */
export function createKeychainStore(): KeyValueStore {
  const options = { keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY }
  return createLimitedStore({
    getItem: (key) => SecureStore.getItemAsync(key, options),
    setItem: (key, value) => SecureStore.setItemAsync(key, value, options),
    removeItem: (key) => SecureStore.deleteItemAsync(key, options),
  })
}

export interface InstallBoundOptions {
  readonly secure: KeyValueStore
  /** Storage that goes away with the app. */
  readonly plain: KeyValueStore
  /** Every key this app keeps in `secure`. */
  readonly keys: readonly string[]
}

/**
 * iOS keeps the keychain when the app is deleted, so a new install could start with the sign-in of
 * whoever had the phone before. A mark in the plain storage, which is deleted with the app, tells
 * a new install: without it the items are wiped before first use.
 *
 * Every call waits for that check and rejects when it can't be made: a mark that can't be read is
 * not a missing one. Nothing is stored before the mark, or the next start would wipe it.
 */
export function createInstallBoundStore(options: InstallBoundOptions): KeyValueStore {
  const { secure, plain, keys } = options
  let checked: Promise<void> | null = null

  async function check(): Promise<void> {
    if ((await plain.getItem(INSTALL_KEY)) !== null) return
    for (const key of keys) await secure.removeItem(key)
    await plain.setItem(INSTALL_KEY, '1')
  }

  function ready(): Promise<void> {
    checked ??= check().catch((error: unknown) => {
      checked = null
      throw error
    })
    return checked
  }

  return {
    getItem: (key) => ready().then(() => secure.getItem(key)),
    setItem: (key, value) => ready().then(() => secure.setItem(key, value)),
    removeItem: (key) => ready().then(() => secure.removeItem(key)),
  }
}
