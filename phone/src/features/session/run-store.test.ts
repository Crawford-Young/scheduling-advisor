import { createMemoryStore, type KeyValueStore } from '@/storage/key-value'
import { freshRun, reduceRun } from './run-state'
import { createRunSaver, planSignature, readRun, savedAtOf } from './run-store'
import { calfRaise, planOf, twoRoutes, wallSit } from './testing'

const KEY = 'run.demo.event-1'
const NOW = 1_800_000_000_000
const DAY = 24 * 60 * 60 * 1000
const plan = planOf(calfRaise, wallSit)
const state = reduceRun(plan, freshRun(plan), {
  type: 'setDone',
  itemId: 'calf-raise',
  setsDone: 0,
  nowMs: NOW,
})

async function saved(store: KeyValueStore = createMemoryStore()): Promise<KeyValueStore> {
  await createRunSaver(store, KEY, plan)(state, NOW)
  return store
}

describe('savedAtOf', () => {
  it('reads when a run was written, also one of another version', async () => {
    const text = (await (await saved()).getItem(KEY))!
    expect(savedAtOf(text)).toBe(NOW)
    expect(savedAtOf(JSON.stringify({ version: 99, savedAtMs: NOW }))).toBe(NOW)
  })

  it.each(['{oops', 'null', '{}', '{"savedAtMs":"soon"}'])('is null for %s', (text) => {
    expect(savedAtOf(text)).toBeNull()
  })
})

describe('readRun', () => {
  it('gives back what was saved', async () => {
    expect(await readRun(await saved(), KEY, plan, NOW + DAY)).toEqual(state)
  })

  it('goes on from the moment it was saved when the clock was set back since', async () => {
    const back = await readRun(await saved(), KEY, plan, NOW - DAY / 2)
    expect(back?.progress['calf-raise']?.clock?.startedAtMs).toBe(NOW - DAY / 2)
  })

  it('is null when nothing is saved', async () => {
    expect(await readRun(createMemoryStore(), KEY, plan, NOW)).toBeNull()
  })

  it('is null a day later, or when saved long after now', async () => {
    const store = await saved()
    expect(await readRun(store, KEY, plan, NOW + DAY + 1)).toBeNull()
    expect(await readRun(store, KEY, plan, NOW - DAY - 1)).toBeNull()
  })

  it('is null when the plan has other exercises or doses', async () => {
    const store = await saved()
    const longer = {
      ...wallSit,
      dose: { kind: 'hold', holds: 2, holdSec: 45, restSec: 20 },
    } as const
    expect(await readRun(store, KEY, planOf(calfRaise, longer), NOW)).toBeNull()
    expect(await readRun(store, KEY, planOf(calfRaise), NOW)).toBeNull()
    expect(await readRun(store, KEY, twoRoutes, NOW)).toBeNull()
  })

  it('stands when only the words or the drawing of an exercise changed', async () => {
    const reworded = { ...wallSit, name: 'Wall sit, low', cues: ['Breathe'], diagram: undefined }
    expect(await readRun(await saved(), KEY, planOf(calfRaise, reworded), NOW)).toEqual(state)
  })

  it.each([
    ['not JSON', '{oops'],
    ['another shape', '{"hello":1}'],
    ['another version', JSON.stringify({ version: 0, savedAtMs: NOW, plan: '', state })],
    [
      'a clock that is no number',
      JSON.stringify({
        version: 1,
        savedAtMs: NOW,
        plan: planSignature(plan),
        state: { ...state, progress: { 'calf-raise': { setsDone: 1, clock: 'soon' } } },
      }),
    ],
  ])('is null for %s', async (_, text) => {
    const store = createMemoryStore()
    await store.setItem(KEY, text)
    expect(await readRun(store, KEY, plan, NOW)).toBeNull()
  })

  it('is null when the store fails', async () => {
    const store = { ...createMemoryStore(), getItem: () => Promise.reject(new Error('locked')) }
    expect(await readRun(store, KEY, plan, NOW)).toBeNull()
  })
})

describe('createRunSaver', () => {
  it('writes one after the other, so the last change is the one kept', async () => {
    const store = createMemoryStore()
    const waiting: (() => void)[] = []
    const slow: KeyValueStore = {
      ...store,
      setItem: async (key, value) => {
        if (key !== KEY) return
        await new Promise<void>((resolve) => waiting.push(resolve))
        await store.setItem(key, value)
      },
    }
    const save = createRunSaver(slow, KEY, plan)
    const first = save(freshRun(plan), NOW)
    const second = save(state, NOW)
    await new Promise((resolve) => setTimeout(resolve))
    expect(waiting).toHaveLength(1)

    waiting[0]?.()
    await first
    await new Promise((resolve) => setTimeout(resolve))
    waiting[1]?.()
    await second

    expect(await readRun(store, KEY, plan, NOW)).toEqual(state)
  })

  it('goes on after a write that failed', async () => {
    const store = createMemoryStore()
    const setItem = jest.fn(store.setItem).mockRejectedValueOnce(new Error('full'))
    const save = createRunSaver({ ...store, setItem }, KEY, plan)
    await save(freshRun(plan), NOW)
    await save(state, NOW)

    expect(await readRun(store, KEY, plan, NOW)).toEqual(state)
  })
})
