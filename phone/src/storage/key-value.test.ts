import AsyncStorage from '@react-native-async-storage/async-storage'

import {
  ANSWER_LIMIT_MS,
  createAsyncStorageStore,
  createMemoryStore,
  type KeyValueStore,
} from './key-value'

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

describe('a phone that does not answer', () => {
  const phone = createAsyncStorageStore()
  /** What the phone does with a call it was slow with. */
  const late: (() => void)[] = []

  beforeEach(() => jest.useFakeTimers())
  afterEach(() => {
    late.length = 0
    jest.restoreAllMocks()
    jest.useRealTimers()
  })

  function hangOnce(call: 'getItem' | 'setItem' | 'removeItem'): void {
    const real = AsyncStorage[call].bind(AsyncStorage) as (...args: unknown[]) => Promise<void>
    jest.spyOn(AsyncStorage, call).mockImplementationOnce(
      (...args: unknown[]) =>
        new Promise<never>((resolve) => {
          late.push(() => void real(...args).then(resolve as () => void))
        }),
    )
  }

  async function answerLate(): Promise<void> {
    late.forEach((answer) => answer())
    await jest.advanceTimersByTimeAsync(0)
  }

  it.each([
    ['getItem', () => phone.getItem('a')],
    ['setItem', () => phone.setItem('a', '1')],
    ['removeItem', () => phone.removeItem('a')],
  ] as const)('fails after a while: %s', async (call, run) => {
    hangOnce(call)
    const failed = expect(run()).rejects.toThrow('The phone did not answer.')
    await jest.advanceTimersByTimeAsync(ANSWER_LIMIT_MS)
    await failed
  })

  it('passes on why the phone could not write, and writes the next value', async () => {
    jest.spyOn(AsyncStorage, 'setItem').mockRejectedValueOnce(new Error('full'))
    await expect(phone.setItem('a', '1')).rejects.toThrow('full')
    await phone.setItem('a', '2')
    expect(await phone.getItem('a')).toBe('2')
  })

  it('leaves no timer behind a call that was answered', async () => {
    await phone.setItem('a', '1')
    expect(jest.getTimerCount()).toBe(0)
  })

  it('never lets a late write win over a newer one, from whichever store that came', async () => {
    hangOnce('setItem')
    const failed = expect(phone.setItem('a', 'older')).rejects.toThrow()
    await jest.advanceTimersByTimeAsync(ANSWER_LIMIT_MS)
    await failed
    await createAsyncStorageStore().setItem('a', 'newer')

    await answerLate()
    expect(await phone.getItem('a')).toBe('newer')
  })

  it('does not bring back by a late write what was removed since', async () => {
    hangOnce('setItem')
    const failed = expect(phone.setItem('a', 'older')).rejects.toThrow()
    await jest.advanceTimersByTimeAsync(ANSWER_LIMIT_MS)
    await failed
    await phone.removeItem('a')

    await answerLate()
    expect(await phone.getItem('a')).toBeNull()
  })

  it('leaves a late write that is still the newest one', async () => {
    hangOnce('setItem')
    const failed = expect(phone.setItem('a', 'only')).rejects.toThrow()
    await jest.advanceTimersByTimeAsync(ANSWER_LIMIT_MS)
    await failed

    const write = jest.spyOn(AsyncStorage, 'setItem').mockClear()
    await answerLate()
    expect(await phone.getItem('a')).toBe('only')
    // The late one itself, and none after it.
    expect(write).toHaveBeenCalledTimes(1)
  })
})
