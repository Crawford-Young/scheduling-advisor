import { act, renderHook } from '@testing-library/react-native'
import { activateKeepAwakeAsync, deactivateKeepAwake } from 'expo-keep-awake'
import type { Plan, PlanItem } from '@/pure/types'
import { createMemoryStore } from '@/storage/key-value'
import { armCircles, calfRaise, planOf, wallSit } from './testing'
import { useSessionRun, type RunIntent } from './useSessionRun'

jest.mock('expo-haptics', () => ({}))
jest.mock('expo-keep-awake', () => ({
  activateKeepAwakeAsync: jest.fn(() => Promise.resolve()),
  deactivateKeepAwake: jest.fn(() => Promise.resolve()),
}))
jest.mock('./feedback')

it('changes nothing until the saved run is read, so that it is never written over', async () => {
  const store = createMemoryStore()
  let answer: (value: string | null) => void = () => undefined
  jest.spyOn(store, 'getItem').mockReturnValue(
    new Promise<string | null>((resolve) => {
      answer = resolve
    }),
  )
  const write = jest.spyOn(store, 'setItem')
  const plan = planOf(calfRaise)
  const { result } = await renderHook(() => useSessionRun(plan, store, 'run.demo.event-1'))

  expect(result.current.act({ type: 'markDone', itemId: 'calf-raise' })).toBeNull()
  expect(result.current.moment).toBeNull()
  expect(write).not.toHaveBeenCalled()

  await act(() => answer(null))
  expect(result.current.moment?.state.doneIds).toEqual([])
})

it('goes on with the live run when the same plan is loaded again', async () => {
  // What is kept is behind: every write fails.
  const store = { ...createMemoryStore(), setItem: () => Promise.reject(new Error('full')) }
  const load = () => planOf(calfRaise, wallSit)
  const { result, rerender } = await renderHook(
    ({ plan }: { readonly plan: Plan }) => useSessionRun(plan, store, 'run.demo.event-1'),
    { initialProps: { plan: load() } },
  )
  await act(async () => void result.current.act({ type: 'markDone', itemId: 'calf-raise' }))

  await rerender({ plan: load() })
  await act(async () => undefined)

  expect(result.current.moment?.state.doneIds).toEqual(['calf-raise'])
})

it('leaves the screen on for a session under this one, whose timer still runs', async () => {
  const store = createMemoryStore()
  const plan = planOf(wallSit)
  const start = { type: 'start' } as const
  const under = await renderHook(() => useSessionRun(plan, store, 'run.demo.event-1'))
  const over = await renderHook(() => useSessionRun(plan, store, 'run.demo.event-2'))
  await act(async () => void under.result.current.act(start))
  await act(async () => void over.result.current.act(start))
  expect(jest.mocked(activateKeepAwakeAsync).mock.calls).toEqual([
    ['run.demo.event-1'],
    ['run.demo.event-2'],
  ])

  await over.unmount()
  expect(jest.mocked(deactivateKeepAwake).mock.calls).toEqual([['run.demo.event-2']])
})

describe('two quick taps', () => {
  beforeEach(() => jest.useFakeTimers({ now: 1_800_000_000_000 }))
  afterEach(() => jest.useRealTimers())

  async function open(...items: readonly PlanItem[]) {
    const store = createMemoryStore()
    const plan = planOf(...items)
    const { result } = await renderHook(() => useSessionRun(plan, store, 'run.demo.event-1'))
    await act(async () => undefined)
    /** The tap a person makes on what is on the screen now, `afterMs` after the last one. */
    const tap = async (intent: RunIntent, afterMs: number): Promise<void> => {
      await act(() => jest.advanceTimersByTimeAsync(afterMs))
      await act(async () => void result.current.act(intent))
    }
    return { result, tap }
  }

  it('on "Set done" keep the rest, whose "Skip" takes its place', async () => {
    const { result, tap } = await open(calfRaise)
    const skip = { type: 'skip', itemId: 'calf-raise', setsDone: 1, segmentIndex: 0 } as const
    await tap({ type: 'setDone', itemId: 'calf-raise', setsDone: 0 }, 1000)
    await tap(skip, 200)
    expect(result.current.moment?.reading?.status).toBe('running')

    await tap(skip, 300)
    expect(result.current.moment?.reading).toBeNull()
    // And the second of two on "Skip" does not count the next set.
    await tap({ type: 'setDone', itemId: 'calf-raise', setsDone: 1 }, 200)
    expect(result.current.moment?.state.progress['calf-raise']?.setsDone).toBe(1)
  })

  it('on "Mark done" finish one exercise, but Finish still stops the clock at once', async () => {
    const { result, tap } = await open(armCircles, wallSit)
    await tap({ type: 'markDone', itemId: 'arm-circles' }, 1000)
    await tap({ type: 'markDone', itemId: 'wall-sit' }, 200)
    expect(result.current.moment?.state.doneIds).toEqual(['arm-circles'])

    await tap({ type: 'start' }, 1000)
    await tap({ type: 'pause' }, 100)
    expect(result.current.moment?.reading?.status).toBe('paused')
  })

  it('on "Not done" do not count a set or start the timer that takes its place', async () => {
    const { result, tap } = await open(calfRaise, wallSit)
    await tap({ type: 'markDone', itemId: 'calf-raise' }, 1000)
    await tap({ type: 'open', itemId: 'calf-raise' }, 1000)
    await tap({ type: 'markNotDone' }, 1000)
    await tap({ type: 'setDone', itemId: 'calf-raise', setsDone: 0 }, 200)
    expect(result.current.moment?.state.doneIds).toEqual([])
    expect(result.current.moment?.reading).toBeNull()
  })

  it('on an exercise open it, and press nothing in it', async () => {
    const { result, tap } = await open(calfRaise, wallSit)
    await tap({ type: 'open', itemId: 'wall-sit' }, 1000)
    await tap({ type: 'start' }, 200)
    expect(result.current.moment?.state.openId).toBe('wall-sit')
    expect(result.current.moment?.reading).toBeNull()
  })

  it('on a version, or on changing it, choose once', async () => {
    const { result, tap } = await open(wallSit)
    await tap({ type: 'changeRoute' }, 1000)
    const before = result.current.moment?.state
    await tap({ type: 'pickRoute', routeId: 'only' }, 200)
    expect(result.current.moment?.state).toBe(before)
    await tap({ type: 'pickRoute', routeId: 'only' }, 1000)
    await tap({ type: 'start' }, 200)
    expect(result.current.moment?.reading).toBeNull()
  })
})
