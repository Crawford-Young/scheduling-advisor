import { at, makeEvent } from '@/features/calendar/testing'
import type { Move } from '@/pure/move'

import { createKeptMove } from './kept-move'
import { createMemoryStore } from './key-value'

const KEY = 'cybond.move.live'
const MOVE: Move = {
  event: makeEvent('Swim', at('13:00'), at('14:00')),
  time: { startAt: at('17:00'), endAt: at('18:00'), allDay: false },
}

it('reads back the move it kept, until it is cleared', async () => {
  const kept = createKeptMove(createMemoryStore(), 'live')
  expect(await kept.read()).toBeNull()
  await kept.save(MOVE)
  expect(await kept.read()).toEqual(MOVE)
  await kept.clear()
  expect(await kept.read()).toBeNull()
})

it('has one for each mode', async () => {
  const store = createMemoryStore()
  await createKeptMove(store, 'demo').save(MOVE)
  expect(await createKeptMove(store, 'live').read()).toBeNull()
})

it.each([
  ['is no JSON', '{'],
  ['is of another version', JSON.stringify({ version: 0, mode: 'live', ...MOVE })],
  ['has no event', JSON.stringify({ version: 1, mode: 'live', time: MOVE.time })],
])('reads none when the entry %s', async (_name, text) => {
  const store = createMemoryStore()
  await store.setItem(KEY, text)
  expect(await createKeptMove(store, 'live').read()).toBeNull()
})

it('rejects when it cannot be read or cleared, but not when it cannot be saved', async () => {
  const no = (): Promise<never> => Promise.reject(new Error('disk'))
  const kept = createKeptMove({ getItem: no, setItem: no, removeItem: no }, 'live')
  await expect(kept.save(MOVE)).resolves.toBeUndefined()
  await expect(kept.read()).rejects.toThrow('disk')
  await expect(kept.clear()).rejects.toThrow('disk')
})
