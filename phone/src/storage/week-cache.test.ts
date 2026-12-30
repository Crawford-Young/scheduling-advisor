import { createDemoSource } from '@/demo/demo-source'

import { createMemoryStore, type KeyValueStore } from './key-value'
import { createWeekCache, type LoadedWeek } from './week-cache'

const NOW = new Date('2027-01-05T18:00:00.000Z')
const now = (): Date => NOW

async function loaded(): Promise<LoadedWeek> {
  const source = createDemoSource({ now, timeZone: 'America/Chicago' })
  const week = await source.getSchedule({ from: '2027-01-03', to: '2027-01-09' })
  const profile = await source.getProfile()
  const habits = await source.getHabits()
  if (!week.ok || !profile.ok || !habits.ok) throw new Error('demo refused')
  return { week: week.data, profile: profile.data, habits: habits.data }
}

/** The one key the cache wrote, and its text. */
async function written(mode: 'live' | 'demo') {
  const entries = new Map<string, string>()
  const store: KeyValueStore = {
    getItem: async (key) => entries.get(key) ?? null,
    setItem: async (key, value) => void entries.set(key, value),
    removeItem: async (key) => void entries.delete(key),
  }
  await createWeekCache(store, mode, now).save(await loaded())
  const [key, value] = [...entries][0]!
  return { store, entries, key, value: JSON.parse(value) as Record<string, unknown> }
}

it('reads back what was saved, with the time of saving', async () => {
  const cache = createWeekCache(createMemoryStore(), 'live', now)
  expect(await cache.read()).toBeNull()
  const week = await loaded()
  await cache.save(week)
  expect(await cache.read()).toEqual({ ...week, savedAt: NOW.toISOString() })
})

it('keeps a week whose profile and habits did not load', async () => {
  const cache = createWeekCache(createMemoryStore(), 'live', now)
  const week = { ...(await loaded()), profile: null, habits: null }
  await cache.save(week)
  expect(await cache.read()).toEqual({ ...week, savedAt: NOW.toISOString() })
})

it('keeps the habits with a time of their own', async () => {
  const cache = createWeekCache(createMemoryStore(), 'live', now)
  const week = { ...(await loaded()), habitsSavedAt: '2027-01-04T08:00:00.000Z' }
  await cache.save(week)
  expect(await cache.read()).toEqual({ ...week, savedAt: NOW.toISOString() })
})

it('uses the clock of the phone by default', async () => {
  const cache = createWeekCache(createMemoryStore(), 'live')
  await cache.save(await loaded())
  const savedAt = Date.parse((await cache.read())!.savedAt)
  expect(Math.abs(Date.now() - savedAt)).toBeLessThan(5_000)
})

it('keeps one key per mode, and clears only its own', async () => {
  const store = createMemoryStore()
  const live = createWeekCache(store, 'live', now)
  const demo = createWeekCache(store, 'demo', now)
  await live.save(await loaded())
  expect(await demo.read()).toBeNull()
  await demo.save(await loaded())
  await live.clear()
  expect(await live.read()).toBeNull()
  expect(await demo.read()).not.toBeNull()
})

it.each<[string, (value: Record<string, unknown>) => string]>([
  ['not JSON', () => '{"week":'],
  ['foreign', () => '["something else"]'],
  ['null', () => 'null'],
  ['of an older version', (value) => JSON.stringify({ ...value, version: 0 })],
  ['of the other mode', (value) => JSON.stringify({ ...value, mode: 'demo' })],
  ['missing a part', (value) => JSON.stringify({ ...value, habits: undefined })],
  ['broken inside', (value) => JSON.stringify({ ...value, week: { events: 3 } })],
])('reads a cache that is %s as none', async (_, spoil) => {
  const { store, key, value } = await written('live')
  await store.setItem(key, spoil(value))
  expect(await createWeekCache(store, 'live', now).read()).toBeNull()
})

it('never throws when the store fails', async () => {
  const fail = (): Promise<never> => Promise.reject(new Error('disk full'))
  const cache = createWeekCache({ getItem: fail, setItem: fail, removeItem: fail }, 'live', now)
  await expect(cache.save(await loaded())).resolves.toBeUndefined()
  await expect(cache.read()).resolves.toBeNull()
  await expect(cache.clear()).resolves.toBeUndefined()
})
