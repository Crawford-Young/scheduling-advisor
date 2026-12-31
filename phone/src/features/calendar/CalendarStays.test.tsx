import 'react-native-gesture-handler/jestSetup'
import { describeStays, PROFILE } from '@/data/testing-stays'

import { CalendarTab } from './CalendarTab'
import { at, HABITS, makeEvent } from './testing'

jest.mock('expo-router', () => ({ router: { navigate: jest.fn() }, useIsFocused: () => true }))

/** The last day of its week, so 3 days and Agenda also show days of a week that never loaded. */
const SATURDAY = '2027-01-09'
const week = {
  timeZone: 'UTC',
  from: '2027-01-02',
  to: SATURDAY,
  events: [
    makeEvent('Sketching', at('12:30', SATURDAY), at('13:30', SATURDAY), {
      tracked: true,
      seriesId: 'sketching',
    }),
    makeEvent('Letters', at('14:30', SATURDAY), at('15:30', SATURDAY)),
  ],
  truncated: false,
}

describe.each([
  ['Day', 'day'],
  ['3 days', 'three-days'],
  ['Week', 'week'],
  ['Agenda', 'agenda'],
])('Calendar', (name, view) => {
  const isAgenda = view === 'agenda'

  describeStays({
    name,
    screen: <CalendarTab />,
    saved: { week, profile: PROFILE, habits: HABITS },
    settings: { 'cybond.calendar.view': view },
    savedAtMs: Date.parse(at('11:50', SATURDAY)),
    nowMs: Date.parse(at('12:00', SATURDAY)),
    // Only the agenda says how often a habit was done. The profile holds only the clock's format.
    freshWhen: [
      'only the profile fails',
      ...(isAgenda ? [] : ['only the habits fail', 'only the habits hang']),
    ],
    stays: [/Sketching/, /Letters/, ...(isAgenda ? [/1 of 3 this week/] : [])],
  })
})
