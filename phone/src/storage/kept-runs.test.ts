import { createMemoryStore, type KeyValueStore } from './key-value'
import { clearRun, clearRuns, keepRun, runKeyOf } from './kept-runs'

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

it('a session never fails for its run, and the next one is kept after a failure', async () => {
  const locked: KeyValueStore = { getItem: broken, setItem: broken, removeItem: broken }
  await expect(keepRun(locked, 'a', 'a run')).resolves.toBeUndefined()
  await expect(clearRun(locked, 'a')).resolves.toBeUndefined()

  const { store } = watched()
  await keepRun(store, 'a', 'a run')
  expect(await store.getItem('a')).toBe('a run')
})
