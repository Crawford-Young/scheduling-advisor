import { judgeMove, type Move } from './move'
import type { ScheduleEvent } from './types'

const at = (time: string): string => `2027-01-05T${time}:00.000Z`
const timed = (startAt: string | null, endAt: string | null) => ({ startAt, endAt, allDay: false })

const MOVE = {
  event: timed(at('13:00'), at('14:00')) as ScheduleEvent,
  time: { startAt: at('17:00'), endAt: at('18:00'), allDay: false },
} satisfies Move

it.each([
  ['saved', 'at the new time', timed(at('17:00'), at('18:00'))],
  [
    'saved',
    'at the new time, written in another way',
    timed('2027-01-05T18:00:00+01:00', at('18:00')),
  ],
  ['not_saved', 'at the old time', timed(at('13:00'), at('14:00'))],
  ['elsewhere', 'at a third time', timed(at('20:00'), at('21:00'))],
  ['elsewhere', 'at the new start with another end', timed(at('17:00'), at('19:00'))],
  ['elsewhere', 'at the old start with another end', timed(at('13:00'), at('15:00'))],
  ['elsewhere', 'without a time', timed(null, null)],
])('is %s with the event %s', (verdict, _where, now) => {
  expect(judgeMove(MOVE, now)).toBe(verdict)
})

it('knows an event that never had an end', () => {
  const move = { ...MOVE, event: { ...MOVE.event, endAt: null } }
  expect(judgeMove(move, timed(at('13:00'), null))).toBe('not_saved')
})
