import AsyncStorage from '@react-native-async-storage/async-storage'

/** Small text values kept on the phone. */
export interface KeyValueStore {
  getItem(key: string): Promise<string | null>
  setItem(key: string, value: string): Promise<void>
  removeItem(key: string): Promise<void>
}

/** How long the phone gets to read or write one value. Far more than it ever needs. */
export const ANSWER_LIMIT_MS = 5_000

/**
 * Fails when the phone doesn't answer in time, so that nothing waits for it for ever. The call
 * itself can't be stopped: it may still be done later.
 */
function withinLimit<T>(call: Promise<T>, onLimit?: () => void): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      onLimit?.()
      reject(new Error('The phone did not answer.'))
    }, ANSWER_LIMIT_MS)
    call.finally(() => clearTimeout(timer)).then(resolve, reject)
  })
}

type Change = () => Promise<void>

/** Makes one store of the phone answer in time, or fail. All its changes must go through this one. */
export function createLimitedStore(phone: KeyValueStore): KeyValueStore {
  /** The newest change of each key. */
  const newest = new Map<string, Change>()

  /**
   * One that is done only after its limit may land on top of a newer one, and take back a check-in
   * that was kept since. The newest one is then written again, and so may be late itself.
   */
  function apply(key: string, change: Change, isAgain: boolean): Promise<void> {
    let isLate = isAgain
    const done = change()
    const rewriteNewest = async (): Promise<void> => {
      const last = newest.get(key)!
      if (isLate && last !== change) await apply(key, last, true)
    }
    // Whoever asked hears of a failure from the answer below.
    done.then(rewriteNewest).catch(() => undefined)
    return withinLimit(done, () => {
      isLate = true
    })
  }

  function changeItem(key: string, change: Change): Promise<void> {
    newest.set(key, change)
    return apply(key, change, false)
  }

  return {
    getItem: (key) => withinLimit(phone.getItem(key)),
    setItem: (key, value) => changeItem(key, () => phone.setItem(key, value)),
    removeItem: (key) => changeItem(key, () => phone.removeItem(key)),
  }
}

/** One for the whole app, whoever asks: they all write to the same phone. */
const asyncStorage = createLimitedStore({
  getItem: (key) => AsyncStorage.getItem(key),
  setItem: (key, value) => AsyncStorage.setItem(key, value),
  removeItem: (key) => AsyncStorage.removeItem(key),
})

export function createAsyncStorageStore(): KeyValueStore {
  return asyncStorage
}

/** Kept only while the app runs: for tests. */
export function createMemoryStore(): KeyValueStore {
  const entries = new Map<string, string>()
  return {
    getItem: (key) => Promise.resolve(entries.get(key) ?? null),
    setItem: (key, value) => Promise.resolve(void entries.set(key, value)),
    removeItem: (key) => Promise.resolve(void entries.delete(key)),
  }
}
