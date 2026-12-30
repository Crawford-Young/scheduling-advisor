import { describeStays } from '@/data/testing-stays'

import { at, makeEvent, makeHabits } from './testing'
import { TodayScreen } from './TodayScreen'

jest.mock('expo-router', () => ({ useRouter: () => ({ push: jest.fn() }) }))

const week = {
  timeZone: 'UTC',
  from: '2027-01-02',
  to: '2027-01-09',
  events: [
    makeEvent('plants', at('12:30'), { title: 'Water the plants' }),
    makeEvent('letter', at('13:30'), { title: 'Write a letter', tracked: false }),
  ],
  truncated: false,
}

describeStays({
  name: 'Today',
  screen: <TodayScreen />,
  saved: { week, habits: makeHabits({ id: 'plants', weeklyTarget: 3, completedThisWeek: 2 }) },
  savedAtMs: Date.parse(at('11:50')),
  nowMs: Date.parse(at('12:00')),
  stays: [/Water the plants/, /Write a letter/, /2 of 3 this week/],
})
