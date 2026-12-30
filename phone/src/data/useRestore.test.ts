import { act, renderHook } from '@testing-library/react-native'
import { AppState, type AppStateStatus } from 'react-native'

import { useSession } from './session-store'
import { useRestore } from './useRestore'

jest.mock('./signed-in', () => ({ getSignedIn: () => null }))

let state: AppStateStatus
const listeners = new Set<(state: AppStateStatus) => void>()
const fails = (): void => useSession.setState(({ unreadable }) => ({ unreadable: unreadable + 1 }))
const restore = jest.fn(async () => fails())

async function moveTo(next: AppStateStatus): Promise<void> {
  state = next
  await act(async () => listeners.forEach((listener) => listener(next)))
}

const pass = (ms: number): Promise<void> => act(() => jest.advanceTimersByTimeAsync(ms))

beforeEach(() => {
  jest.useFakeTimers()
  state = 'active'
  listeners.clear()
  restore.mockClear().mockImplementation(async () => fails())
  Object.defineProperty(AppState, 'currentState', { configurable: true, get: () => state })
  jest.spyOn(AppState, 'addEventListener').mockImplementation((_type, listener) => {
    listeners.add(listener)
    return { remove: () => void listeners.delete(listener) }
  })
  useSession.setState({ mode: 'starting', unreadable: 0, restore })
})

it('reads who is signed in, once when that works', async () => {
  restore.mockImplementation(async () => useSession.setState({ mode: 'signed-out' }))
  const { result } = await renderHook(useRestore)
  await pass(60_000)
  expect(result.current).toBe(false)
  expect(restore).toHaveBeenCalledTimes(1)
  expect(listeners.size).toBe(0)
})

it('tries again by itself while the app is open, and gives up after the third time', async () => {
  const { result } = await renderHook(useRestore)
  expect(result.current).toBe(false)
  await pass(1_000)
  expect(restore).toHaveBeenCalledTimes(2)
  expect(result.current).toBe(false)
  await pass(1_000)
  expect(result.current).toBe(true)
  await pass(60_000)
  expect(restore).toHaveBeenCalledTimes(3)
})

it('waits while the app is in the background, and reads when the person comes back', async () => {
  state = 'background'
  await renderHook(useRestore)
  await pass(60_000)
  await moveTo('inactive')
  expect(restore).toHaveBeenCalledTimes(1)
  await moveTo('active')
  expect(restore).toHaveBeenCalledTimes(2)
})

it('still reads when the person comes back after it gave up', async () => {
  useSession.setState({ unreadable: 3 })
  await renderHook(useRestore)
  restore.mockImplementation(async () => useSession.setState({ mode: 'signed-in' }))
  await moveTo('active')
  expect(useSession.getState().mode).toBe('signed-in')
})
