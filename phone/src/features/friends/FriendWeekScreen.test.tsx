import { act, cleanup, fireEvent, screen, within } from '@testing-library/react-native'
import { Linking } from 'react-native'

import type { ApiResult } from '@/data/source'
import { describeStays, PROFILE } from '@/data/testing-stays'
import type { FriendEvent, FriendPublicEvent, FriendWeek, SharedDetail } from '@/pure/types'

import { FriendsScreen } from './FriendsScreen'
import { FriendWeekScreen } from './FriendWeekScreen'
import {
  bad,
  BO,
  BROKEN,
  calls,
  DEE,
  GONE,
  good,
  never,
  NOBODY,
  NOW,
  OFFLINE,
  pass,
  show,
} from './testing'

const mockLeave = jest.fn()
let mockId: string | undefined = 'b'
jest.mock('@/components/useLeave', () => ({ useLeave: () => mockLeave }))
jest.mock('expo-router', () => ({ useLocalSearchParams: () => ({ friendshipId: mockId }) }))

const DETAILS: readonly SharedDetail[] = [
  { id: 'n', kind: 'note', text: 'Meet by the fountain.' },
  {
    id: 'c',
    kind: 'checklist',
    label: 'Bring',
    items: [
      { text: 'Water', done: true },
      { text: 'Towel', done: false },
    ],
  },
  { id: 'l', kind: 'link', label: 'Map', url: 'https://maps.example/lawn' },
  { id: 'x', kind: 'link', label: 'Odd', url: 'intent://odd' },
  { id: 'y', kind: 'link', label: '', url: 'https://plain.example' },
  { id: 'v', kind: 'checklist', label: '', items: [{ text: 'Hat', done: false }] },
  {
    id: 'e',
    kind: 'exercise',
    plan: {
      routes: [
        {
          id: 'r',
          name: 'Warm-up',
          items: [
            {
              id: 'q',
              name: 'Squat',
              variant: 'Slow',
              dose: { kind: 'sets', sets: 3, repsMin: 10, repsMax: 10, restSec: 60 },
              cues: ['Keep your heels down.'],
            },
            {
              id: 'p',
              name: 'Circle',
              dose: {
                kind: 'circuit',
                rounds: 2,
                parts: [{ id: 'z', name: 'Plank', dose: { kind: 'hold', holds: 1, holdSec: 30 } }],
              },
              cues: [],
            },
          ],
        },
      ],
    },
  },
  { id: 'u', kind: 'hologram' } as never,
]
const WALK: FriendPublicEvent = {
  kind: 'public',
  id: 'w',
  title: 'Walk',
  startAt: '2027-01-05T18:30:00.000Z',
  endAt: '2027-01-05T19:30:00.000Z',
  allDay: false,
  color: 'blue',
  location: 'North lawn',
  description: 'Bring a mat.',
  completed: false,
  details: DETAILS,
}
const BUSY: FriendEvent = {
  kind: 'busy',
  startAt: '2027-01-06T09:00:00.000Z',
  endAt: '2027-01-06T12:00:00.000Z',
}
const weekOf = (weekStart: string, events: readonly FriendEvent[] = [WALK, BUSY]): FriendWeek => ({
  friend: BO,
  timeZone: 'UTC',
  weekStart,
  weekEnd: weekStart,
  events,
})

const button = (name: string) => screen.getByRole('button', { name })
const press = async (name: string): Promise<void> => {
  await fireEvent.press(button(name))
  await pass(1)
}
const pressOnceUp = async (name: string): Promise<void> => {
  await pass(1_000)
  await press(name)
}

describe('FriendWeekScreen', () => {
  beforeEach(() => {
    mockId = 'b'
    jest.useFakeTimers({ now: NOW })
    jest.clearAllMocks()
    calls.getFriends.mockImplementation(async () => good({ ...NOBODY, friends: [BO] }))
    calls.getFriendWeek.mockImplementation(async (_id, { week }) => good(weekOf(week)))
  })
  afterEach(async () => {
    await cleanup()
    jest.useRealTimers()
  })

  it('has the days that have something, and a busy time that can not be pressed', async () => {
    await show(<FriendWeekScreen />)
    expect(
      screen.getAllByRole('header').map((node) => node.props.accessibilityLabel as unknown),
    ).toEqual([undefined, 'Today, Tuesday, January 5', 'Tomorrow, Wednesday, January 6'])
    expect(screen.getByRole('header', { name: 'Bo Lake' })).toBeOnTheScreen()
    expect(screen.getByText('@bo')).toBeOnTheScreen()
    expect(button('Walk, 6:30 to 7:30 PM, North lawn')).toBeOnTheScreen()
    expect(screen.getByLabelText('Busy, 9:00 AM to 12:00 PM')).toBeOnTheScreen()
    expect(screen.queryByRole('button', { name: /Busy/ })).toBeNull()
  })

  it('goes to other weeks and back to this one', async () => {
    await show(<FriendWeekScreen />)
    expect(screen.getByText('Jan 3 to Jan 9')).toBeOnTheScreen()
    expect(screen.queryByRole('button', { name: 'This week' })).toBeNull()
    await press('Next week')
    expect(screen.getByText('Jan 10 to Jan 16')).toBeOnTheScreen()
    await press('This week')
    await press('Previous week')
    expect(calls.getFriendWeek).toHaveBeenLastCalledWith('b', {
      week: '2026-12-27',
      timeZone: 'UTC',
    })
  })

  it('is on this week again when the arrows lead back to it', async () => {
    await show(<FriendWeekScreen />)
    await press('Next week')
    await press('Previous week')
    expect(screen.getByText('Jan 3 to Jan 9')).toBeOnTheScreen()
    expect(screen.queryByRole('button', { name: 'This week' })).toBeNull()
  })

  it('keeps an open event when a new week begins', async () => {
    jest.setSystemTime(Date.parse('2027-01-09T23:58:00.000Z'))
    await show(<FriendWeekScreen />)
    await press('Walk, 6:30 to 7:30 PM, North lawn')
    calls.getFriendWeek.mockImplementation(never)
    await pass(5 * 60_000)
    expect(screen.getByText('Jan 10 to Jan 16')).toBeOnTheScreen()
    expect(within(screen.getByTestId('friend-event')).getByText('Walk')).toBeOnTheScreen()
  })

  it('says that a week has nothing in it', async () => {
    calls.getFriendWeek.mockImplementation(async (_id, { week }) => good(weekOf(week, [])))
    await show(<FriendWeekScreen />)
    expect(screen.getByText('Nothing to show this week.')).toBeOnTheScreen()
  })

  it('opens what is shared of an event, with nothing to change it', async () => {
    const open = jest.spyOn(Linking, 'openURL').mockRejectedValue(new Error('No browser'))
    await show(<FriendWeekScreen />)
    await press('Walk, 6:30 to 7:30 PM, North lawn')
    const sheet = within(screen.getByTestId('friend-event'))
    for (const text of [
      'Walk',
      'Tuesday, January 5',
      '6:30 to 7:30 PM',
      'North lawn',
      'Bring a mat.',
      'Meet by the fountain.',
      'Bring',
      'Map',
      'https://maps.example/lawn',
      'Odd',
      'intent://odd',
      'Warm-up',
      'Squat',
      'Slow',
      'Circle',
      'Keep your heels down.',
    ]) {
      expect(sheet.getByText(text)).toBeOnTheScreen()
    }
    expect(sheet.getByText(/^Plank, /)).toBeOnTheScreen()
    expect(sheet.getByLabelText('Water, done')).toBeOnTheScreen()
    expect(sheet.getByLabelText('Towel, not done')).toBeOnTheScreen()
    expect(sheet.queryAllByRole('button')).toEqual([])
    expect(sheet.getByLabelText('Hat, not done')).toBeOnTheScreen()
    expect(
      sheet.getAllByRole('link').map((node) => node.props.accessibilityLabel as unknown),
    ).toEqual(['Map, https://maps.example/lawn', 'https://plain.example'])
    expect(sheet.getAllByText('https://plain.example')).toHaveLength(1)
    expect(open).not.toHaveBeenCalled()

    await fireEvent.press(sheet.getByRole('link', { name: 'Map, https://maps.example/lawn' }))
    await pass(1)
    expect(open).toHaveBeenCalledWith('https://maps.example/lawn')
    expect(sheet.getByText('This link did not open.')).toBeOnTheScreen()
    await press('Close')
    expect(screen.queryByTestId('friend-event')).toBeNull()
  })

  it('leaves out of an event what is not shared', async () => {
    const plain = {
      ...WALK,
      startAt: '2027-01-05T00:00:00.000Z',
      endAt: '2027-01-05T23:59:00.000Z',
      allDay: true,
      location: null,
      description: null,
      details: [],
    }
    calls.getFriendWeek.mockImplementation(async (_id, { week }) => good(weekOf(week, [plain])))
    await show(<FriendWeekScreen />)
    await press('Walk, All day')
    const sheet = within(screen.getByTestId('friend-event'))
    // The title and when it is, and nothing else.
    expect(sheet.getAllByText(/./).map(({ props }) => props.children as unknown)).toEqual([
      'Walk',
      'Tuesday, January 5',
      'All day',
    ])
  })

  it('asks before it removes a friend, by name, and does nothing on Cancel', async () => {
    await show(<FriendWeekScreen />)
    await press('Remove friend')
    expect(screen.getByRole('header', { name: 'Remove Bo Lake?' })).toBeOnTheScreen()
    expect(
      screen.getByText(
        "Neither of you will see what the other shares with friends. They aren't told.",
      ),
    ).toBeOnTheScreen()
    // The question came up under the finger.
    await press('Remove')
    expect(calls.removeFriend).not.toHaveBeenCalled()
    await pressOnceUp('Cancel')
    expect(screen.queryByText('Remove Bo Lake?')).toBeNull()
    await pressOnceUp('Remove friend')
    await press('Close')
    expect(screen.queryByText('Remove Bo Lake?')).toBeNull()
  })

  it('removes the friend and goes back, with nothing said about a missing week', async () => {
    let answer: (value: ApiResult<never>) => void = () => undefined
    calls.removeFriend.mockImplementation(() => new Promise((resolve) => (answer = resolve)))
    await show(<FriendWeekScreen />)
    await press('Remove friend')
    await pressOnceUp('Remove')
    expect(button('Remove')).toBeBusy()
    // It stays until the answer is there.
    await press('Close')
    expect(button('Cancel')).toBeDisabled()
    await act(async () => answer(good({ outcome: 'removed' }) as never))
    await pass(1)
    expect(calls.removeFriend).toHaveBeenCalledWith('b')
    expect(mockLeave).toHaveBeenCalledTimes(1)
    expect(screen.queryByText("This week can't be shown.")).toBeNull()
    expect(screen.queryByText('Remove Bo Lake?')).toBeNull()
  })

  it.each([
    [OFFLINE, "You're offline, so this may not have been sent."],
    [BROKEN, 'This did not go through.'],
  ])('says that it did not remove (%j), and one sent again is done', async (error, text) => {
    calls.removeFriend.mockImplementation(async () => bad(error))
    await show(<FriendWeekScreen />)
    await press('Remove friend')
    await pressOnceUp('Remove')
    expect(screen.getByText(text)).toBeOnTheScreen()
    expect(mockLeave).not.toHaveBeenCalled()
    calls.removeFriend.mockImplementation(async () => bad(GONE))
    await press('Try again')
    expect(mockLeave).toHaveBeenCalledTimes(1)
  })

  it('says only that a week can not be shown when it is gone, though one was loaded', async () => {
    await show(<FriendWeekScreen />)
    await press('Walk, 6:30 to 7:30 PM, North lawn')
    calls.getFriendWeek.mockImplementation(async () => bad(GONE))
    calls.getFriends.mockClear()
    await pass(60_000)
    await press('Close')
    await press('Next week')
    await pass(5_000)
    expect(screen.getByText("This week can't be shown.")).toBeOnTheScreen()
    expect(screen.queryByText('Walk')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Remove friend' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Next week' })).toBeNull()
    expect(calls.getFriends).toHaveBeenCalledTimes(1)
    await press('Go back')
    expect(mockLeave).toHaveBeenCalledTimes(1)
  })

  it('says once that the week of a friend without a username can not be shown', async () => {
    mockId = 'd'
    calls.getFriends.mockImplementation(async () => good({ ...NOBODY, friends: [DEE] }))
    calls.getFriendWeek.mockImplementation(async () => bad(GONE))
    await show(
      <>
        <FriendWeekScreen />
        <FriendsScreen />
      </>,
    )
    await pass(10 * 60_000)
    expect(screen.getAllByText("This week can't be shown.")).toHaveLength(1)
    // Still a friend, after the list was loaded again.
    expect(button('Dee Marsh')).toBeOnTheScreen()
    expect(screen.queryByText(/no longer|not friends/i)).toBeNull()
    expect(calls.getFriendWeek).toHaveBeenCalledTimes(1)
    expect(calls.getFriends).toHaveBeenCalledTimes(2)
  })

  it.each([
    [OFFLINE, "You're offline and this week isn't loaded yet."],
    [BROKEN, 'This week did not load.'],
  ])('says that a week did not load (%j), and tries again', async (error, text) => {
    calls.getFriendWeek.mockImplementation(async () => bad(error))
    await show(<FriendWeekScreen />)
    expect(screen.getByRole('header', { name: 'Bo Lake' })).toBeOnTheScreen()
    expect(screen.getByText(text)).toBeOnTheScreen()
    calls.getFriendWeek.mockImplementation(async (_id, { week }) => good(weekOf(week)))
    await press('Try again')
    expect(button('Walk, 6:30 to 7:30 PM, North lawn')).toBeOnTheScreen()
  })

  it('has a title before it knows the name', async () => {
    calls.getFriends.mockImplementation(never)
    calls.getFriendWeek.mockImplementation(never)
    await show(<FriendWeekScreen />)
    expect(screen.getByRole('header', { name: 'Friend' })).toBeOnTheScreen()
    expect(screen.getByRole('progressbar', { name: 'Loading this week' })).toBeOnTheScreen()
    expect(screen.queryByRole('button', { name: 'Remove friend' })).toBeNull()
  })
})

describeStays({
  name: "A friend's week",
  screen: <FriendWeekScreen />,
  saved: {
    friendWeek: weekOf('2027-01-03'),
    friends: { ...NOBODY, friends: [BO] },
    profile: PROFILE,
  },
  savedAtMs: NOW - 60_000,
  nowMs: NOW,
  stays: ['Bo Lake', 'Walk', 'Busy', 'Jan 3 to Jan 9'],
  freshWhen: [
    'only the week fails',
    'only the profile fails',
    'only the habits fail',
    'only the habits hang',
    'only the friends fail',
  ],
})
