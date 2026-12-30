import { act, renderHook } from '@testing-library/react-native'
import { createMemoryStore } from '@/storage/key-value'
import { calfRaise, planOf } from './testing'
import { useSessionRun } from './useSessionRun'

jest.mock('expo-haptics', () => ({}))
jest.mock('expo-keep-awake', () => ({}))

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

  expect(result.current.act({ type: 'markDone' })).toBeNull()
  expect(result.current.moment).toBeNull()
  expect(write).not.toHaveBeenCalled()

  await act(() => answer(null))
  expect(result.current.moment?.state.doneIds).toEqual([])
})
