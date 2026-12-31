import { createMemoryStore, type KeyValueStore } from './key-value'
import { clearOldRuns, clearRun, clearRuns, keepRun, runKeyOf } from './kept-runs'

const broken = (): Promise<never> => Promise.reject(new Error('locked'))

/** A store whose keys can be listed. */
function watched(): { readonly store: KeyValueStore; readonly keys: Set<string> } {
  const store = createMemoryStore()
  const keys = new Set<string>()
  return {
    keys,
    store: {
      getItem: store.getItem,
      setItem: (key, value) => store.setItem(key, value).then(() => void keys.add(key)),
      removeItem: (key) => store.removeItem(key).then(() => void keys.delete(key)),
    },
  }
}

describe('runKeyOf', () => {
  it('keeps the runs of two days of the demo apart, whose events have the same ids', () => {
    expect(runKeyOf('demo', 'event-1', '2027-01-05')).not.toBe(
      runKeyOf('demo', 'event-1', '2027-01-06'),
    )
  })

  it('stays the same when a real event is moved', () => {
    expect(runKeyOf('live', 'event-1', '2027-01-05')).toBe(
      runKeyOf('live', 'event-1', '2027-01-06'),
    )
  })
})

describe('clearRuns', () => {
  it('removes every run of one mode, and none of the other', async () => {
    const { store, keys } = watched()
    const first = runKeyOf('demo', 'event-1', '2027-01-05')
    const second = runKeyOf('demo', 'event-2', null)
    const live = runKeyOf('live', 'event-1', '2027-01-05')
    await Promise.all([first, second, live].map((key) => keepRun(store, key, 'a run')))
    await keepRun(store, first, 'a later run')
    expect(await store.getItem(first)).toBe('a later run')

    await clearRuns(store, 'demo')
    expect(await store.getItem(first)).toBeNull()
    expect(await store.getItem(second)).toBeNull()
    expect(await store.getItem(live)).toBe('a run')

    await clearRuns(store, 'live')
    expect([...keys]).toEqual([])
  })

  it('takes a list it cannot read for an empty one', async () => {
    const { store, keys } = watched()
    await store.setItem('cybond.runs', '{oops')
    await clearRuns(store, 'demo')
    expect([...keys]).toEqual([])
  })

  it('fails when one stays behind, which the next call then removes', async () => {
    const { store, keys } = watched()
    await keepRun(store, runKeyOf('live', 'event-1', null), 'a run')
    await expect(clearRuns({ ...store, removeItem: broken }, 'live')).rejects.toThrow('locked')
    await clearRuns(store, 'live')
    expect([...keys]).toEqual([])
  })
})

describe('clearRun', () => {
  it('leaves nothing behind', async () => {
    const { store, keys } = watched()
    await keepRun(store, 'a', 'a run')
    await clearRun(store, 'a')
    expect([...keys]).toEqual([])
  })
})

describe('clearOldRuns', () => {
  const DAY = 24 * 60 * 60 * 1000
  const NOW = Date.parse('2027-01-05T12:00:00.000Z')
  const key = runKeyOf('live', 'event-1', null)
  const savedAtOf = (text: string): number | null => (text === '?' ? null : Number(text))

  function clear(store: KeyValueStore, nowMs = NOW, needed: readonly string[] = []) {
    const isNeeded = (other: string): boolean => needed.includes(other)
    return clearOldRuns(store, 'live', { nowMs, savedAtOf, isNeeded })
  }

  it('removes a run last written over 30 days ago, and leaves the others', async () => {
    const { store, keys } = watched()
    const newer = runKeyOf('live', 'event-2', null)
    const demo = runKeyOf('demo', 'event-1', '2026-11-01')
    await keepRun(store, key, String(NOW - 30 * DAY - 1))
    await keepRun(store, newer, String(NOW - 30 * DAY))
    await keepRun(store, demo, String(NOW - 90 * DAY))

    await clear(store)
    expect([...keys].sort()).toEqual([newer, demo, 'cybond.runs'].sort())
    await clearRuns(store, 'demo')
    await clearRuns(store, 'live')
    expect([...keys]).toEqual([])
  })

  it('leaves one that is still needed, however old', async () => {
    const { store } = watched()
    await keepRun(store, key, String(NOW - 90 * DAY))
    await clear(store, NOW, [key])
    expect(await store.getItem(key)).not.toBeNull()
  })

  it.each([
    ['cannot be read', '?'],
    ['is still to come', String(NOW + 365 * DAY)],
  ])('counts from now when the time of a run %s', async (_, text) => {
    const { store, keys } = watched()
    await keepRun(store, key, text)
    await clear(store)
    // Counted from the first time, not anew each time.
    await clear(store, NOW + 20 * DAY)
    await clear(store, NOW + 30 * DAY)
    expect(await store.getItem(key)).toBe(text)
    await clear(store, NOW + 30 * DAY + 1)
    expect([...keys]).toEqual([])
  })

  it('keeps and clears a run it has counted from now as any other', async () => {
    const { store, keys } = watched()
    await keepRun(store, key, '?')
    await clear(store)
    await keepRun(store, key, String(NOW + DAY))
    await clear(store, NOW + 31 * DAY)
    expect(await store.getItem(key)).not.toBeNull()
    await clearRun(store, key)
    expect([...keys]).toEqual([])
  })

  it('takes a run that is gone off the list, and leaves one it cannot read or remove', async () => {
    const { store, keys } = watched()
    await keepRun(store, key, String(NOW - 90 * DAY))
    const isRun = (other: string): boolean => other === key
    await clear({ ...store, getItem: (k) => (isRun(k) ? broken() : store.getItem(k)) })
    await clear({ ...store, removeItem: (k) => (isRun(k) ? broken() : store.removeItem(k)) })
    expect(await store.getItem(key)).not.toBeNull()
    await clear({ ...store, getItem: broken })

    await store.removeItem(key)
    await clear(store)
    expect([...keys]).toEqual([])
  })

  it('writes nothing when there is nothing to change', async () => {
    const { store } = watched()
    await keepRun(store, key, String(NOW))
    const setItem = jest.fn(store.setItem)
    await clear({ ...store, setItem, removeItem: broken })
    expect(setItem).not.toHaveBeenCalled()
  })
})

it('a session never fails for its run, and the next one is kept after a failure', async () => {
  const locked: KeyValueStore = { getItem: broken, setItem: broken, removeItem: broken }
  await expect(keepRun(locked, 'a', 'a run')).resolves.toBeUndefined()
  await expect(clearRun(locked, 'a')).resolves.toBeUndefined()

  const { store } = watched()
  await keepRun(store, 'a', 'a run')
  expect(await store.getItem('a')).toBe('a run')
})
