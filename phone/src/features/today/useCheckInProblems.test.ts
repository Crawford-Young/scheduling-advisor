import { renderHook } from '@testing-library/react-native'

import { useCheckInQueue } from '@/features/check-in-queue/useCheckInQueue'

import { useCheckInProblems } from './useCheckInProblems'

jest.mock('@/data/DataProvider', () => ({ useData: () => ({ checkIns: null }) }))
jest.mock('@/features/check-in-queue/useCheckInQueue', () => ({ useCheckInQueue: jest.fn() }))

const problems = async (
  stuckCount: number,
  unreadableCount: number,
): Promise<readonly string[]> => {
  jest.mocked(useCheckInQueue).mockReturnValue({ stuckCount, unreadableCount } as never)
  return (await renderHook(() => useCheckInProblems())).result.current
}

it('names what does not get through, and never a number of what cannot be read', async () => {
  expect(await problems(0, 0)).toEqual([])
  expect(await problems(1, 0)).toEqual([expect.stringContaining('still being tried')])
  expect(await problems(0, 3)).toEqual([expect.stringMatching(/^Some check-ins/)])
})
