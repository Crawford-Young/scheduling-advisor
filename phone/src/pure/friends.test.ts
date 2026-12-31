import {
  friendDays,
  initialsOf,
  nameOf,
  weekLabel,
  withAccepted,
  withoutFriend,
  withoutRequest,
} from './friends'
import type { Friend, FriendEvent, Friends, FriendWeek } from './types'

const person = (friendshipId: string, name: string | null, username: string | null): Friend => ({
  friendshipId,
  name,
  username,
  image: null,
})
const LIST: Friends = {
  friends: [person('b', 'Bo Lake', 'bo'), person('d', null, 'dee')],
  incoming: [{ ...person('c', 'cy Moss', 'cy'), requestedAt: '2027-01-01T00:00:00.000Z' }],
  outgoing: [],
}

it.each([
  ['Robin Vale', 'robinv', 'Robin Vale', 'RV'],
  ['  mia  van  Dale ', null, 'mia  van  Dale', 'MV'],
  ['  ', 'dee', 'dee', 'D'],
  [null, null, 'Someone without a name', ''],
])('names %j and %j', (name, username, shown, initials) => {
  expect(nameOf(person('a', name, username))).toBe(shown)
  expect(initialsOf(person('a', name, username))).toBe(initials)
})

it('moves an accepted request to its place among the friends, once', () => {
  const after = withAccepted(LIST, 'c')
  expect(after.friends.map(nameOf)).toEqual(['Bo Lake', 'cy Moss', 'dee'])
  expect(after.friends[1]).not.toHaveProperty('requestedAt')
  expect(after.incoming).toEqual([])
  expect(withAccepted(after, 'c')).toEqual(after)
  expect(withAccepted({ ...after, incoming: LIST.incoming }, 'c')).toEqual(after)
})

it('puts one with neither a name nor a username first, as the server does', () => {
  const nobody = { ...person('n', null, null), requestedAt: '2027-01-01T00:00:00.000Z' }
  const after = withAccepted({ ...LIST, incoming: [nobody] }, 'n')
  expect(after.friends.map(({ friendshipId }) => friendshipId)).toEqual(['n', 'b', 'd'])
})

it('takes out a request and a friend', () => {
  expect(withoutRequest(LIST, 'c')).toEqual({ ...LIST, incoming: [] })
  expect(withoutFriend(LIST, 'b').friends.map(nameOf)).toEqual(['dee'])
})

const publicEvent = (over: Partial<FriendEvent>): FriendEvent => ({
  kind: 'public',
  id: 'e',
  title: 'Walk',
  startAt: '2027-01-05T18:30:00.000Z',
  endAt: '2027-01-05T19:30:00.000Z',
  allDay: false,
  color: 'blue',
  location: 'North lawn',
  description: null,
  completed: false,
  details: [],
  ...over,
})
const weekOf = (events: readonly FriendEvent[]): FriendWeek => ({
  friend: person('b', 'Bo Lake', 'bo'),
  timeZone: 'UTC',
  weekStart: '2027-01-03',
  weekEnd: '2027-01-09',
  events,
})

it('lists each day that has something, with the times and the place in words', () => {
  const week = weekOf([
    publicEvent({
      id: 'm',
      title: 'Market',
      startAt: '2027-01-03T00:00:00.000Z',
      endAt: '2027-01-03T23:59:00.000Z',
      allDay: true,
      location: null,
    }),
    { kind: 'busy', startAt: '2027-01-05T09:00:00.000Z', endAt: '2027-01-05T12:00:00.000Z' },
    publicEvent({}),
    { kind: 'busy', startAt: '2027-01-06T22:00:00.000Z', endAt: '2027-01-07T01:00:00.000Z' },
  ])
  const days = friendDays(week, '2027-01-05', false)
  expect(days.map(({ title, subtitle }) => `${title}, ${subtitle}`)).toEqual([
    'Sunday, Jan 3',
    'Today, Tuesday, Jan 5',
    'Tomorrow, Wednesday, Jan 6',
    'Thursday, Jan 7',
  ])
  expect(days.map(({ rows }) => rows.map(({ title, line }) => [title, line]))).toEqual([
    [['Market', 'All day']],
    [
      ['Busy', '9:00 AM to 12:00 PM'],
      ['Walk', '6:30 to 7:30 PM, North lawn'],
    ],
    [['Busy', '10:00 PM to 1:00 AM']],
    [['Busy', 'Until 1:00 AM']],
  ])
  const keys = days.flatMap(({ rows }) => rows.map(({ key }) => key))
  expect(new Set(keys).size).toBe(keys.length)
  expect(days[1]!.rows.map(({ event }) => event.kind)).toEqual(['busy', 'public'])
})

it('has only the parts on its own seven days of what runs in from Saturday or out past the next', () => {
  const span = (startAt: string, endAt: string) => ({ startAt, endAt })
  const inward = span('2027-01-02T22:00:00.000Z', '2027-01-03T02:00:00.000Z')
  const outward = span('2027-01-09T23:00:00.000Z', '2027-01-10T01:30:00.000Z')
  const over = span('2027-01-01T09:00:00.000Z', '2027-01-04T10:00:00.000Z')
  const days = friendDays(
    weekOf([
      { kind: 'busy', ...over },
      publicEvent({ id: 'in', title: 'Late show', location: null, ...inward }),
      { kind: 'busy', ...inward },
      // Ends as the week begins, and begins as it ends: neither is on any of its days.
      { kind: 'busy', ...span('2027-01-02T22:00:00.000Z', '2027-01-03T00:00:00.000Z') },
      { kind: 'busy', ...span('2027-01-10T00:00:00.000Z', '2027-01-10T02:00:00.000Z') },
      publicEvent({ id: 'out', title: 'Night walk', location: null, ...outward }),
      { kind: 'busy', ...outward },
    ]),
    '2027-01-20',
    false,
  )
  expect(days.map(({ date, rows }) => [date, rows.map((row) => [row.title, row.line])])).toEqual([
    [
      '2027-01-03',
      [
        ['Busy', 'All day'],
        ['Late show', 'Until 2:00 AM'],
        ['Busy', 'Until 2:00 AM'],
      ],
    ],
    ['2027-01-04', [['Busy', 'Until 10:00 AM']]],
    [
      '2027-01-09',
      [
        ['Night walk', '11:00 PM to 1:30 AM'],
        ['Busy', '11:00 PM to 1:30 AM'],
      ],
    ],
  ])
})

const DAY = '2027-01-05'
const lineOf = (event: FriendEvent): string =>
  friendDays(weekOf([event]), '2027-01-20', false).find(({ date }) => date === DAY)!.rows[0]!.line

it.each([
  ['to 11:59 PM', `${DAY}T00:00:00.000Z`, `${DAY}T23:59:00.000Z`, 'All day'],
  ['to the next midnight', `${DAY}T00:00:00.000Z`, '2027-01-06T00:00:00.000Z', 'All day'],
  ['into the next day', `${DAY}T00:00:00.000Z`, '2027-01-06T09:00:00.000Z', 'All day'],
  ['from the day before', '2027-01-04T09:00:00.000Z', `${DAY}T23:59:00.000Z`, 'All day'],
  ['to 11:58 PM', `${DAY}T00:00:00.000Z`, `${DAY}T23:58:00.000Z`, '12:00 AM to 11:58 PM'],
  ['from 12:01 AM', `${DAY}T00:01:00.000Z`, `${DAY}T23:59:00.000Z`, '12:01 AM to 11:59 PM'],
])('says of busy time %s', (_name, startAt, endAt, line) => {
  expect(lineOf({ kind: 'busy', startAt, endAt })).toBe(line)
})

it('goes by the days of the zone in the answer', () => {
  // Saturday 11 PM to Sunday 1 AM in New York, all of it Sunday in UTC.
  const late = { startAt: '2027-01-03T04:00:00.000Z', endAt: '2027-01-03T06:00:00.000Z' }
  const week = { ...weekOf([{ kind: 'busy', ...late }]), timeZone: 'America/New_York' }
  expect(friendDays(week, '2027-01-20', false)[0]!.rows[0]!.line).toBe('Until 1:00 AM')
})

it('says which week it is, with the year when that is another one', () => {
  expect(weekLabel('2027-01-03', '2027-01-05')).toBe('Jan 3 to Jan 9')
  expect(weekLabel('2026-12-27', '2027-01-05')).toBe('Dec 27, 2026 to Jan 2, 2027')
  expect(weekLabel('2026-12-27', '2026-12-30')).toBe('Dec 27, 2026 to Jan 2, 2027')
  expect(weekLabel('2028-01-02', '2027-01-05')).toBe('Jan 2 to Jan 8, 2028')
})
