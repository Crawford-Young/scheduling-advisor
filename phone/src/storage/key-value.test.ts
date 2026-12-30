import { createAsyncStorageStore, createMemoryStore, type KeyValueStore } from './key-value'

describe.each<[string, () => KeyValueStore]>([
  ['memory', createMemoryStore],
  ['AsyncStorage', createAsyncStorageStore],
])('%s store', (_, create) => {
  it('keeps, replaces and removes a value', async () => {
    const store = create()
    expect(await store.getItem('a')).toBeNull()
    await store.setItem('a', '1')
    await store.setItem('a', '2')
    expect(await store.getItem('a')).toBe('2')
    await store.removeItem('a')
    expect(await store.getItem('a')).toBeNull()
  })
})
