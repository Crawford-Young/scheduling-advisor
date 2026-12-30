import { createDemoSource } from '@/demo/demo-source'
import type { Habits, Profile, Schedule } from '@/pure/types'

import { createMemoryStore, type KeyValueStore } from './key-value'
import { createWeekCache, type CacheMode } from './week-cache'

const NOW_MS = Date.parse('2027-01-05T18:00:00.000Z')
const EARLIER_MS = NOW_MS - 3_600_000
const NOTHING = { week: null, profile: null, habits: null }

interface Answers {
  readonly week: Schedule
  readonly profile: Profile
  readonly habits: Habits
}

async function loaded(): Promise<Answers> {
  const source = createDemoSource({ now: () => new Date(NOW_MS), timeZone: 'America/Chicago' })
  const week = await source.getSchedule({ from: '2027-01-03', to: '2027-01-09' })
  const profile = await source.getProfile()
  const habits = await source.getHabits()
  if (!week.ok || !profile.ok || !habits.ok) throw new Error('demo refused')
  return { week: week.data, profile: profile.data, habits: habits.data }
}

/** A store whose entries the test can see. */
function openStore(): { readonly store: KeyValueStore; readonly entries: Map<string, string> } {
  const entries = new Map<string, string>()
  const store: KeyValueStore = {
    getItem: async (key) => entries.get(key) ?? null,
    setItem: async (key, value) => void entries.set(key, value),
    removeItem: async (key) => void entries.delete(key),
  }
  return { store, entries }
}

/** What the version before wrote: everything in the week's entry. */
function writtenBefore(answers: Answers, over: Record<string, unknown> = {}): string {
  const savedAt = new Date(NOW_MS).toISOString()
  return JSON.stringify({ version: 1, mode: 'live', savedAt, ...answers, ...over })
}

it('reads back each answer with its own time', async () => {
  const cache = createWeekCache(createMemoryStore(), 'live')
  expect(await cache.read()).toEqual(NOTHING)
  const { week, profile, habits } = await loaded()

  await cache.save('week', { ...week, askedAtMs: NOW_MS - 10 }, NOW_MS)
  await cache.save('profile', profile, NOW_MS + 1)
  await cache.save('habits', habits, EARLIER_MS)

  expect(await cache.read()).toEqual({
    week: { data: { ...week, askedAtMs: NOW_MS - 10 }, loadedAtMs: NOW_MS },
    profile: { data: profile, loadedAtMs: NOW_MS + 1 },
    habits: { data: habits, loadedAtMs: EARLIER_MS },
  })
})

it('keeps habits when there is no week to keep', async () => {
  const cache = createWeekCache(createMemoryStore(), 'live')
  const { habits } = await loaded()
  await cache.save('habits', habits, NOW_MS)
  expect(await cache.read()).toEqual({ ...NOTHING, habits: { data: habits, loadedAtMs: NOW_MS } })
})

it('leaves out what is only of use while the app runs', async () => {
  const cache = createWeekCache(createMemoryStore(), 'live')
  const { habits } = await loaded()
  await cache.save('habits', { ...habits, kept: true }, NOW_MS)
  expect((await cache.read()).habits?.data).toEqual(habits)
})

it('clears everything of its own mode, and nothing of the other', async () => {
  const { store, entries } = openStore()
  const answers = await loaded()
  const fill = async (mode: CacheMode): Promise<void> => {
    const cache = createWeekCache(store, mode)
    await cache.save('week', answers.week, NOW_MS)
    await cache.save('profile', answers.profile, NOW_MS)
    await cache.save('habits', answers.habits, NOW_MS)
  }
  await fill('live')
  const live = [...entries.keys()]
  await fill('demo')

  await createWeekCache(store, 'demo').clear()

  expect([...entries.keys()]).toEqual(live)
  expect(await createWeekCache(store, 'demo').read()).toEqual(NOTHING)
  expect((await createWeekCache(store, 'live').read()).habits?.data).toEqual(answers.habits)
})

describe('a copy written by the version before', () => {
  const KEY = 'cybond.week.live'

  it.each([
    ['with the week', undefined, NOW_MS],
    ['under a time of their own', new Date(EARLIER_MS).toISOString(), EARLIER_MS],
  ])('still reads, with habits loaded %s', async (_, habitsSavedAt, habitsLoadedAtMs) => {
    const { store } = openStore()
    const answers = await loaded()
    await store.setItem(KEY, writtenBefore(answers, { habitsSavedAt }))
    expect(await createWeekCache(store, 'live').read()).toEqual({
      week: { data: answers.week, loadedAtMs: NOW_MS },
      profile: { data: answers.profile, loadedAtMs: NOW_MS },
      habits: { data: answers.habits, loadedAtMs: habitsLoadedAtMs },
    })
  })

  it('reads without the profile and the habits it did not have', async () => {
    const { store } = openStore()
    const answers = await loaded()
    await store.setItem(KEY, writtenBefore(answers, { profile: null, habits: null }))
    expect(await createWeekCache(store, 'live').read()).toEqual({
      ...NOTHING,
      week: { data: answers.week, loadedAtMs: NOW_MS },
    })
  })

  it('never stands in front of habits kept since', async () => {
    const { store } = openStore()
    const answers = await loaded()
    await store.setItem(KEY, writtenBefore(answers))
    const cache = createWeekCache(store, 'live')
    const newer = { ...answers.habits, habits: [] }
    await cache.save('habits', newer, NOW_MS + 1)
    expect((await cache.read()).habits).toEqual({ data: newer, loadedAtMs: NOW_MS + 1 })
  })
})

it.each<[string, (value: Record<string, unknown>) => string]>([
  ['not JSON', () => '{"week":'],
  ['foreign', () => '["something else"]'],
  ['null', () => 'null'],
  ['of an older version', (value) => JSON.stringify({ ...value, version: 0 })],
  ['of the other mode', (value) => JSON.stringify({ ...value, mode: 'demo' })],
  ['without its answer', (value) => JSON.stringify({ ...value, week: undefined })],
  ['broken inside', (value) => JSON.stringify({ ...value, week: { events: 3 } })],
])('reads an entry that is %s as none, and the others all the same', async (_, spoil) => {
  const { store, entries } = openStore()
  const { week, habits } = await loaded()
  const cache = createWeekCache(store, 'live')
  await cache.save('week', week, NOW_MS)
  const [key, value] = [...entries][0]!
  await cache.save('habits', habits, NOW_MS)

  entries.set(key, spoil(JSON.parse(value) as Record<string, unknown>))

  expect(await cache.read()).toEqual({ ...NOTHING, habits: { data: habits, loadedAtMs: NOW_MS } })
})

it('never throws when the store fails, except for what stays behind', async () => {
  const fail = (): Promise<never> => Promise.reject(new Error('disk full'))
  const cache = createWeekCache({ getItem: fail, setItem: fail, removeItem: fail }, 'live')
  await expect(cache.save('week', (await loaded()).week, NOW_MS)).resolves.toBeUndefined()
  await expect(cache.read()).resolves.toEqual(NOTHING)
  await expect(cache.clear()).rejects.toThrow('disk full')
})

it.each(['week', 'profile', 'habits'] as const)(
  'rejects when only the %s stays behind, and removes the rest',
  async (part) => {
    const { store, entries } = openStore()
    const answers = await loaded()
    const cache = createWeekCache(
      {
        ...store,
        removeItem: (key) =>
          key === `cybond.${part}.live` ? Promise.reject(new Error('busy')) : store.removeItem(key),
      },
      'live',
    )
    for (const name of ['week', 'profile', 'habits'] as const) {
      await cache.save(name, answers[name], NOW_MS)
    }

    await expect(cache.clear()).rejects.toThrow('busy')

    expect([...entries.keys()]).toEqual([`cybond.${part}.live`])
  },
)
