import type { Unsent } from '@/pure/outbox'

import { createKeptOutbox, type KeptOutbox } from './kept-outbox'
import { createMemoryStore, type KeyValueStore } from './key-value'

const ONE: Unsent = {
  chatId: 'c1',
  id: 'm1',
  text: 'Free on Friday?',
  state: 'not_sent',
  why: { kind: 'offline' },
  above: null,
}
const TWO: Unsent = { ...ONE, id: 'm2', state: 'sending', why: null, above: ['m1'] }
const NONE = { account: null, outbox: [] }
const LIVE = 'cybond.unsent.live'

let store: KeyValueStore
let kept: KeptOutbox
beforeEach(() => {
  store = createMemoryStore()
  kept = createKeptOutbox(store)
})

it('reads back what was saved, and is empty without messages', async () => {
  expect(await kept.read()).toEqual(NONE)
  expect(await kept.save({ account: 'a', outbox: [ONE, TWO] })).toBe(true)
  expect(await kept.read()).toEqual({ account: 'a', outbox: [ONE, TWO] })
  await kept.save({ account: 'a', outbox: [] })
  expect(await store.getItem(LIVE)).toBeNull()
})

it('drops only what makes no sense', async () => {
  const outbox = [{ ...ONE, state: 'flying' }, 7, TWO]
  await store.setItem(LIVE, JSON.stringify({ version: 1, account: 'a', outbox }))
  expect(await kept.read()).toEqual({ account: 'a', outbox: [TWO] })
  for (const text of ['{', '[]', '{"version":2,"account":null,"outbox":[]}']) {
    await store.setItem(LIVE, text)
    expect(await kept.read()).toEqual(NONE)
  }
})

it('never fails a start or a sending when the phone does', async () => {
  const fails = (): Promise<never> => Promise.reject(new Error('disk'))
  const broken = createKeptOutbox({ getItem: fails, setItem: fails, removeItem: fails })
  expect(await broken.read()).toEqual(NONE)
  expect(await broken.save({ account: 'a', outbox: [ONE] })).toBe(false)
  expect(await broken.readAside('a')).toEqual([])
  await expect(broken.putAside()).rejects.toThrow('disk')
  await expect(broken.clear()).rejects.toThrow('disk')
})

it('gives what was put aside only to the same account', async () => {
  await kept.save({ account: 'a', outbox: [ONE] })
  await kept.putAside()
  await kept.save({ account: 'a', outbox: [TWO] })
  await kept.putAside()
  expect(await kept.read()).toEqual(NONE)
  expect(await kept.readAside('a')).toEqual([ONE, TWO])
  expect(await kept.readAside('b')).toEqual([])
  expect(await kept.readAside('a')).toEqual([])
})

it('puts nothing aside when nobody knows whose it is, and clears both', async () => {
  await kept.save({ account: null, outbox: [ONE] })
  await kept.putAside()
  expect(await kept.readAside('a')).toEqual([])

  await kept.save({ account: 'a', outbox: [ONE] })
  await kept.putAside()
  await kept.save({ account: 'a', outbox: [TWO] })
  await kept.clear()
  expect(await kept.read()).toEqual(NONE)
  expect(await kept.readAside('a')).toEqual([])
})
