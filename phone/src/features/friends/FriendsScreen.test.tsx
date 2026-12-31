import { act, cleanup, fireEvent, screen } from '@testing-library/react-native'
import { router } from 'expo-router'
import { useState, type ReactElement } from 'react'

import type { ApiResult } from '@/data/source'
import { describeStays, PROFILE } from '@/data/testing-stays'

import { FriendsScreen } from './FriendsScreen'
import {
  ASH,
  bad,
  BO,
  BROKEN,
  calls,
  DEE,
  GONE,
  good,
  IVY,
  KIT,
  never,
  NOBODY,
  NOW,
  OFFLINE,
  pass,
  show,
} from './testing'

const mockLeave = jest.fn()
jest.mock('@/components/useLeave', () => ({ useLeave: () => mockLeave }))
jest.mock('expo-router', () => ({ router: { navigate: jest.fn() } }))

const LIST = { friends: [BO, DEE], incoming: [ASH, IVY], outgoing: [KIT] }
const button = (name: string) => screen.getByRole('button', { name })
const press = async (name: string): Promise<void> => {
  await fireEvent.press(button(name))
  await pass(1)
}

describe('FriendsScreen', () => {
  beforeEach(() => {
    jest.useFakeTimers({ now: NOW })
    jest.clearAllMocks()
    calls.getFriends.mockImplementation(async () => good(LIST))
  })
  afterEach(async () => {
    await cleanup()
    jest.useRealTimers()
  })

  it('has the requests to answer, the friends, and the requests sent, in that order', async () => {
    await show(<FriendsScreen />)
    expect(screen.getAllByRole('header').map(({ props }) => props.children as unknown)).toEqual([
      'Friends',
      'Requests to you',
      'Your friends',
      'Requests you sent',
    ])
    expect(
      screen.getAllByRole('button').map((node) => node.props.accessibilityLabel as unknown),
    ).toEqual([
      'Back',
      'Accept, Ash Rowan',
      'Decline, Ash Rowan',
      'Accept, Ivy Pond',
      'Decline, Ivy Pond',
      'Bo Lake, @bo',
      'Dee Marsh',
    ])
    expect(screen.getByText('Kit Linden')).toBeOnTheScreen()
    expect(screen.queryByText(/loaded/i)).toBeNull()
  })

  it("opens a friend's week, and goes back", async () => {
    await show(<FriendsScreen />)
    await press('Bo Lake, @bo')
    expect(router.navigate).toHaveBeenCalledWith(
      { pathname: '/friends/[friendshipId]', params: { friendshipId: 'b' } },
      { dangerouslySingular: true },
    )
    await press('Back')
    expect(mockLeave).toHaveBeenCalledTimes(1)
  })

  it('says where to add people when there is nobody', async () => {
    calls.getFriends.mockImplementation(async () => good(NOBODY))
    await show(<FriendsScreen />)
    expect(screen.getByText('No friends yet. Add people on the Cybond site.')).toBeOnTheScreen()
    expect(screen.getAllByRole('header')).toHaveLength(1)
  })

  it('says so too under a request, when there are only requests', async () => {
    calls.getFriends.mockImplementation(async () => good({ ...NOBODY, incoming: [ASH] }))
    await show(<FriendsScreen />)
    expect(screen.getByText('No friends yet. Add people on the Cybond site.')).toBeOnTheScreen()
    expect(button('Accept, Ash Rowan')).toBeOnTheScreen()
  })

  it.each([
    ['Accept', 'acceptFriendRequest', 'You and Ash Rowan are friends now.'],
    ['Decline', 'declineFriendRequest', 'You declined the request from Ash Rowan.'],
  ] as const)('%s keeps its row busy, and then says what came of it', async (label, call, said) => {
    let answer: (value: ApiResult<never>) => void = () => undefined
    calls[call].mockImplementation((() => new Promise((resolve) => (answer = resolve))) as never)
    await show(<FriendsScreen />)
    await press(`${label}, Ash Rowan`)
    expect(button('Accept, Ash Rowan')).toBeDisabled()
    expect(button('Decline, Ash Rowan')).toBeDisabled()
    expect(button(`${label}, Ash Rowan`)).toBeBusy()
    expect(button('Accept, Ivy Pond')).toBeEnabled()

    calls.getFriends.mockImplementation(never)
    await act(async () => answer(good({ outcome: 'done' }) as never))
    await pass(1)
    expect(calls[call]).toHaveBeenCalledWith('a')
    expect(screen.getByText(said)).toBeOnTheScreen()
    expect(screen.queryByRole('button', { name: 'Accept, Ash Rowan' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Ash Rowan, @ash' }) !== null).toBe(
      label === 'Accept',
    )
  })

  it.each([
    [OFFLINE, "You're offline, so this may not have been sent."],
    [BROKEN, 'This did not go through.'],
  ])('says in the row that it failed (%j), and tries the same again', async (error, text) => {
    calls.declineFriendRequest.mockImplementation(async () => bad(error))
    await show(<FriendsScreen />)
    await press('Decline, Ash Rowan')
    expect(screen.getByText(text)).toBeOnTheScreen()
    expect(button('Accept, Ash Rowan')).toBeEnabled()

    // The first answer was lost, so the server knows of no such request now.
    calls.declineFriendRequest.mockImplementation(async () => bad(GONE))
    calls.getFriends.mockImplementation(async () => good({ ...LIST, incoming: [IVY] }))
    await pass(1_000)
    await press('Try again, Ash Rowan')
    expect(calls.declineFriendRequest).toHaveBeenCalledTimes(2)
    expect(calls.acceptFriendRequest).not.toHaveBeenCalled()
    expect(screen.queryByText(text)).toBeNull()
    expect(screen.getByText('You declined the request from Ash Rowan.')).toBeOnTheScreen()
  })

  it.each([
    ['Accept', 'acceptFriendRequest'],
    ['Decline', 'declineFriendRequest'],
  ] as const)('says that a request is gone at the first %s answered 404', async (label, call) => {
    calls[call].mockImplementation(async () => bad(GONE))
    await show(<FriendsScreen />)
    calls.getFriends.mockClear()
    calls.getFriends.mockImplementation(never)
    await press(`${label}, Ash Rowan`)
    expect(calls.getFriends).toHaveBeenCalledTimes(1)
    expect(screen.getByText('The request from Ash Rowan is no longer there.')).toBeOnTheScreen()
    expect(screen.queryByText('Ash Rowan')).toBeNull()
  })

  it('keeps a row busy, and then its failure, when the screen is left and opened again', async () => {
    let answer: (value: ApiResult<never>) => void = () => undefined
    calls.acceptFriendRequest.mockImplementation(() => new Promise((resolve) => (answer = resolve)))
    let leave: (away: boolean) => void = () => undefined
    function LeftAndBack(): ReactElement | null {
      const [away, setAway] = useState(false)
      leave = setAway
      return away ? null : <FriendsScreen />
    }
    await show(<LeftAndBack />)
    await press('Accept, Ash Rowan')
    await act(async () => leave(true))
    await act(async () => leave(false))
    await pass(1)
    expect(button('Accept, Ash Rowan')).toBeBusy()
    expect(button('Decline, Ash Rowan')).toBeDisabled()
    expect(button('Decline, Ivy Pond')).toBeEnabled()

    await act(async () => leave(true))
    await act(async () => answer(bad(OFFLINE)))
    await act(async () => leave(false))
    await pass(1)
    expect(screen.getByText("You're offline, so this may not have been sent.")).toBeOnTheScreen()
    expect(button('Try again, Ash Rowan')).toBeEnabled()
  })

  it('takes no second half of a double tap for the row that moved up', async () => {
    calls.acceptFriendRequest.mockImplementation(async () => good({ outcome: 'accepted' }))
    await show(<FriendsScreen />)
    calls.getFriends.mockImplementation(never)
    await press('Accept, Ash Rowan')
    await press('Accept, Ivy Pond')
    expect(calls.acceptFriendRequest).toHaveBeenCalledTimes(1)
    await pass(1_000)
    await press('Accept, Ivy Pond')
    expect(calls.acceptFriendRequest).toHaveBeenLastCalledWith('i')
  })

  it.each([
    [OFFLINE, "You're offline and your friends aren't loaded yet."],
    [BROKEN, 'Your friends did not load.'],
  ])('says that nothing loaded (%j), and tries again', async (error, text) => {
    calls.getFriends.mockImplementation(async () => bad(error))
    await show(<FriendsScreen />)
    expect(screen.getByText(text)).toBeOnTheScreen()
    calls.getFriends.mockImplementation(async () => good(LIST))
    await press('Try again')
    expect(button('Bo Lake, @bo')).toBeOnTheScreen()
  })

  it('shows that it loads', async () => {
    calls.getFriends.mockImplementation(never)
    await show(<FriendsScreen />)
    expect(screen.getByRole('progressbar', { name: 'Loading your friends' })).toBeOnTheScreen()
  })
})

describeStays({
  name: 'Friends',
  screen: <FriendsScreen />,
  saved: { friends: LIST, profile: PROFILE },
  savedAtMs: NOW - 60_000,
  nowMs: NOW,
  stays: ['Bo Lake', 'Ash Rowan', 'Kit Linden', 'Requests to you'],
  freshWhen: [
    'only the week fails',
    'only the profile fails',
    'only the habits fail',
    'only the habits hang',
    "only a friend's week fails",
  ],
})
