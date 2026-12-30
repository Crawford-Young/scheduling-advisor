import { createMemoryStore, type KeyValueStore } from '@/storage/key-value'
import { keepRun, runKeyOf } from '@/storage/kept-runs'
import { createWeekCache } from '@/storage/week-cache'

import { createSessionStore } from './session-store'

const failing: KeyValueStore = {
  getItem: () => Promise.reject(new Error('disk')),
  setItem: () => Promise.reject(new Error('disk')),
  removeItem: () => Promise.reject(new Error('disk')),
}

it('starts signed out on a new phone', async () => {
  const session = createSessionStore(createMemoryStore())
  expect(session.getState().mode).toBe('starting')
  await session.getState().restore()
  expect(session.getState().mode).toBe('signed-out')
})

it('comes back to the demo after a restart, until it is left', async () => {
  const store = createMemoryStore()
  await createSessionStore(store).getState().startDemo()

  const second = createSessionStore(store)
  await second.getState().restore()
  expect(second.getState().mode).toBe('demo')
  await second.getState().leave()
  expect(second.getState().mode).toBe('signed-out')

  const third = createSessionStore(store)
  await third.getState().restore()
  expect(third.getState().mode).toBe('signed-out')
})

it('reads a stored mode it does not know as signed out', async () => {
  const store: KeyValueStore = { ...createMemoryStore(), getItem: async () => 'something else' }
  const session = createSessionStore(store)
  await session.getState().restore()
  expect(session.getState().mode).toBe('signed-out')
})

it('clears the week kept for the demo when leaving, and no other', async () => {
  const store = createMemoryStore()
  const week = { timeZone: 'Etc/UTC', from: '2027-01-02', to: '2027-01-09', truncated: false }
  const loaded = { week: { ...week, events: [] }, profile: null, habits: null }
  await createWeekCache(store, 'demo').save(loaded)
  await createWeekCache(store, 'live').save(loaded)
  const session = createSessionStore(store)
  await session.getState().startDemo()

  await session.getState().leave()

  expect(await createWeekCache(store, 'demo').read()).toBeNull()
  expect(await createWeekCache(store, 'live').read()).not.toBeNull()
})

it('removes the runs the demo kept when leaving, and no other', async () => {
  const store = createMemoryStore()
  const demo = runKeyOf('demo', 'event-1', '2027-01-05')
  const live = runKeyOf('live', 'event-1', '2027-01-05')
  await keepRun(store, demo, 'a run')
  await keepRun(store, live, 'a run')
  const session = createSessionStore(store)
  await session.getState().startDemo()

  await session.getState().leave()

  expect(await store.getItem(demo)).toBeNull()
  expect(await store.getItem(live)).toBe('a run')
})

it('does not undo a choice made while it was still reading', async () => {
  const session = createSessionStore(createMemoryStore())
  const reading = session.getState().restore()
  await session.getState().startDemo()
  await reading
  expect(session.getState().mode).toBe('demo')
})

it('works for as long as the app runs when the phone cannot store anything', async () => {
  const session = createSessionStore(failing)
  await session.getState().restore()
  expect(session.getState().mode).toBe('signed-out')
  await session.getState().startDemo()
  expect(session.getState().mode).toBe('demo')
  await session.getState().leave()
  expect(session.getState().mode).toBe('signed-out')
})
