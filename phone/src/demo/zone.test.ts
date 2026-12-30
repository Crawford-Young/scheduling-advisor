import { instantAt } from './zone'

const at = (date: string, hour: number, minute: number, zone: string): string =>
  instantAt(date, hour, minute, zone).toISOString()

it.each([
  ['America/Havana', '2027-03-14', '2027-03-14T05:00:00.000Z'],
  ['America/Santiago', '2027-09-05', '2027-09-05T04:00:00.000Z'],
  ['Atlantic/Azores', '2027-03-28', '2027-03-28T01:00:00.000Z'],
])('starts a day that has no midnight on that day: %s %s', (zone, date, first) => {
  expect(at(date, 0, 0, zone)).toBe(first)
})

it.each([
  ['before the clocks go forward', '2027-03-14', 1, 30, '2027-03-14T07:30:00.000Z'],
  ['after the clocks go forward', '2027-03-14', 3, 0, '2027-03-14T08:00:00.000Z'],
  ['a time the clocks skip', '2027-03-14', 2, 30, '2027-03-14T08:30:00.000Z'],
  ['a time the clocks show twice, the first', '2027-11-07', 1, 30, '2027-11-07T06:30:00.000Z'],
  ['after the clocks go back', '2027-11-07', 3, 0, '2027-11-07T09:00:00.000Z'],
])('reads %s', (_, date, hour, minute, instant) => {
  expect(at(date, hour, minute, 'America/Chicago')).toBe(instant)
})

it('reads a zone ahead of UTC', () => {
  expect(at('2027-01-05', 0, 0, 'Pacific/Kiritimati')).toBe('2027-01-04T10:00:00.000Z')
})
