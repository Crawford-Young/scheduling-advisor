/** For tests only: the friend screens over a source whose friend calls a test answers. */
import { act, render } from '@testing-library/react-native'
import type { ReactElement } from 'react'
import { SafeAreaProvider } from 'react-native-safe-area-context'

import { DataProvider } from '@/data/DataProvider'
import type { ApiFailure, ApiResult, CybondSource } from '@/data/source'
import { noCy } from '@/data/testing-cy'
import { friendsNotAsked } from '@/data/testing'
import { PHONE, PROFILE } from '@/data/testing-stays'
import type { Friend, FriendRequest, Friends } from '@/pure/types'
import { createMemoryStore } from '@/storage/key-value'

/** A Tuesday at noon. */
export const NOW = Date.parse('2027-01-05T12:00:00.000Z')
/** Past the one retry. */
const SETTLED_MS = 5_000

export const GONE: ApiFailure = { kind: 'refused', status: 404, code: 'not_found' }
export const OFFLINE: ApiFailure = { kind: 'offline' }
export const BROKEN: ApiFailure = { kind: 'server', status: 500 }

export const good = <T,>(data: T): ApiResult<T> => ({ ok: true, data })
export const bad = (error: ApiFailure): ApiResult<never> => ({ ok: false, error })
export const never = (): Promise<never> => new Promise(() => undefined)

export const BO: Friend = { friendshipId: 'b', name: 'Bo Lake', username: 'bo', image: null }
export const DEE: Friend = { friendshipId: 'd', name: 'Dee Marsh', username: null, image: null }
export const requestOf = (friend: Friend): FriendRequest => ({
  ...friend,
  requestedAt: '2027-01-01T00:00:00.000Z',
})
export const ASH = requestOf({ friendshipId: 'a', name: 'Ash Rowan', username: 'ash', image: null })
export const IVY = requestOf({ friendshipId: 'i', name: 'Ivy Pond', username: 'ivy', image: null })
export const KIT = requestOf({
  friendshipId: 'k',
  name: 'Kit Linden',
  username: 'kit',
  image: null,
})
export const NOBODY: Friends = { friends: [], incoming: [], outgoing: [] }

const failed = (): Promise<ApiResult<never>> => Promise.resolve(bad(BROKEN))
export const calls = {
  getProfile: jest.fn(() => Promise.resolve(good(PROFILE))),
  getHabits: failed,
  getSchedule: failed,
  getEvent: failed,
  saveCheckIn: failed,
  createEvent: failed,
  editEvent: failed,
  deleteEvent: failed,
  getSeriesDeletePreview: failed,
  ...friendsNotAsked,
  cy: noCy,
}
const makeSource = (): CybondSource => calls

export async function pass(ms: number): Promise<void> {
  await act(() => jest.advanceTimersByTimeAsync(ms))
}

export async function show(screen: ReactElement): Promise<void> {
  await render(
    <SafeAreaProvider initialMetrics={PHONE}>
      <DataProvider mode="live" makeSource={makeSource} store={createMemoryStore()}>
        {screen}
      </DataProvider>
    </SafeAreaProvider>,
  )
  await pass(SETTLED_MS)
}
