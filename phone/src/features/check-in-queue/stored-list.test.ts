import { readStoredList, storedListText, type StoredList } from './stored-list'

const RUN = {
  eventId: 'run',
  checkIn: { kind: 'day', answer: 'did', checkedInAt: '2027-01-05T18:00:00.000Z' },
} as const
const GYM = {
  eventId: 'gym',
  checkIn: {
    kind: 'session',
    routeId: 'gym',
    results: [
      { itemId: 'squat', status: 'partial', actual: { kind: 'sets', reps: [5, 0] }, note: 'Knee' },
      {
        itemId: 'loop',
        status: 'done',
        actual: {
          kind: 'circuit',
          rounds: 2,
          parts: [{ partId: 'plank', actual: { kind: 'hold', holdSec: [30], weight: '5 kg' } }],
        },
      },
      { itemId: 'row', status: 'skipped' },
    ],
    checkedInAt: '2027-01-05T19:00:00.000Z',
  },
} as const
const SWIM = {
  eventId: 'swim',
  checkIn: { kind: 'day', answer: 'didnt', note: null, checkedInAt: '2027-01-05T20:00:00.000Z' },
  code: 'plan_mismatch',
} as const
const NO_CODE = { eventId: 'walk', checkIn: RUN.checkIn } as const

const EMPTY: StoredList = { waiting: [], refused: [], unreadable: [] }
const LIST: StoredList = {
  waiting: [RUN, GYM],
  refused: [SWIM, NO_CODE],
  unreadable: ['an earlier run'],
}

it('reads back what was written', () => {
  expect(readStoredList(storedListText(LIST))).toEqual(LIST)
})

it('reads nothing stored as an empty list', () => {
  expect(readStoredList(null)).toEqual(EMPTY)
})

/** A list as it is written, holding only these. */
const text = (list: object): string =>
  JSON.stringify({ version: 1, waiting: [], refused: [], unreadable: [], ...list })

it('sets aside each entry it cannot read, whole, and reads the rest', () => {
  const noMoment = { eventId: 'x', checkIn: { kind: 'day', answer: 'did' } }
  const newKind = { eventId: 'y', checkIn: { kind: 'mood', checkedInAt: RUN.checkIn.checkedInAt } }
  const newCode = { ...SWIM, code: 'moved' }
  const list = readStoredList(
    text({
      waiting: [noMoment, RUN, newKind, null],
      refused: [newCode, SWIM],
      unreadable: ['older'],
    }),
  )
  expect(list).toEqual({
    waiting: [RUN],
    refused: [SWIM],
    unreadable: [
      'older',
      text({ waiting: [noMoment] }),
      text({ waiting: [newKind] }),
      text({ waiting: [null] }),
      text({ refused: [newCode] }),
    ],
  })
  expect(readStoredList(storedListText(list))).toEqual(list)
})

it('reads what was set aside once it can, before what came later', () => {
  const list = readStoredList(
    text({
      waiting: [GYM],
      refused: [NO_CODE],
      unreadable: ['older', text({ waiting: [RUN] }), text({ refused: [SWIM] })],
    }),
  )
  expect(list).toEqual({ waiting: [RUN, GYM], refused: [SWIM, NO_CODE], unreadable: ['older'] })
})

it.each([
  ['not JSON', '{"version":1,"wai'],
  ['foreign', '["something else"]'],
  ['of another version', text({ version: 2, waiting: [RUN] })],
])('sets aside a whole text that is %s', (_, whole) => {
  const list = readStoredList(whole)
  expect(list).toEqual({ ...EMPTY, unreadable: [whole] })
  expect(readStoredList(storedListText(list))).toEqual(list)
})
