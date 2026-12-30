import { describe, expect, it } from 'vitest'
import type { CheckInResult, SessionItem, SessionRoute } from '@/lib/schemas/session-plan'
import {
  type CheckInItemChange,
  checkInChangesSchema,
  everyChange,
  mergeCheckInResults,
} from './check-in-merge'

const SQUAT: SessionItem = {
  id: 'squat',
  name: 'Squat',
  dose: { kind: 'sets', sets: 3, repsMin: 8, repsMax: 8, restSec: 60 },
  cues: [],
}
const WALK: SessionItem = {
  id: 'walk',
  name: 'Walk',
  dose: { kind: 'duration', minutes: 20 },
  cues: [],
}
const FINISHER: SessionItem = {
  id: 'finisher',
  name: 'Finisher',
  dose: {
    kind: 'circuit',
    rounds: 3,
    parts: [{ id: 'press', name: 'Press', dose: { kind: 'duration', minutes: 1 } }],
  },
  cues: [],
} as SessionItem

function routeOf(...items: SessionItem[]): SessionRoute {
  return { id: 'main', name: 'Main', items: items as SessionRoute['items'] }
}

const squat = (reps: number[], more: Partial<CheckInResult> = {}, weight = '20 kg') =>
  ({
    itemId: 'squat',
    status: 'done',
    actual: { kind: 'sets', reps, weight },
    ...more,
  }) as CheckInResult

const SKIPPED: CheckInResult = { itemId: 'squat', status: 'skipped' }

/** The squat's result after a save of `sent` over `stored`, naming `fields`. */
function merged(sent: CheckInResult, stored: CheckInResult, ...fields: string[]): CheckInResult {
  const changed: CheckInItemChange[] = [{ itemId: 'squat', fields }]
  return mergeCheckInResults(routeOf(SQUAT), [sent], [stored], changed)[0]!
}

describe('mergeCheckInResults', () => {
  it('keeps a stored item the save does not name, and takes the named one', () => {
    const run = { itemId: 'walk', status: 'done', note: 'ran after all' } as const
    const old = { itemId: 'walk', status: 'skipped' } as const
    const sent = squat([8, 8, 8], { note: 'felt heavy' })
    expect(
      mergeCheckInResults(
        routeOf(SQUAT, WALK),
        [sent, old],
        [run, squat([8, 8, 8])],
        [{ itemId: 'squat', fields: ['note'] }],
      ),
    ).toEqual([sent, run])
  })

  it('takes an item that has no stored result as it was sent, and keeps one not sent', () => {
    const run = { itemId: 'walk', status: 'done' } as const
    expect(mergeCheckInResults(routeOf(SQUAT, WALK), [squat([8, 8, 8])], [run], [])).toEqual([
      squat([8, 8, 8]),
      run,
    ])
  })

  it('leaves out what the plan no longer holds or measures so', () => {
    const gone = { itemId: 'gone', status: 'done' } as const
    const other = { itemId: 'walk', status: 'done', actual: { kind: 'intervals', rounds: 2 } }
    expect(
      mergeCheckInResults(
        routeOf(SQUAT, WALK),
        [squat([8, 8, 8])],
        [gone, other as CheckInResult],
        [],
      ),
    ).toEqual([squat([8, 8, 8])])
  })

  it('merges two sets and the weight of one item one by one', () => {
    expect(merged(squat([8, 5, 8]), squat([7, 8, 8], {}, '25 kg'), 'value1')).toEqual(
      squat([7, 5, 8], {}, '25 kg'),
    )
    expect(merged(squat([8, 8, 8], {}, '30 kg'), squat([7, 8, 8]), 'weight')).toEqual(
      squat([7, 8, 8], {}, '30 kg'),
    )
  })

  it('takes an answer over a stored one when neither holds numbers', () => {
    const done: CheckInResult = { itemId: 'squat', status: 'done' }
    expect(merged({ ...done, status: 'partial' }, done, 'status').status).toBe('partial')
    // Stored numbers for another count of sets than the plan has now are left out.
    expect(merged(done, squat([8, 8]))).toEqual(done)
  })

  it('takes a cleared weight and a cleared note, and keeps stored ones not named', () => {
    const bare: CheckInResult = {
      itemId: 'squat',
      status: 'done',
      actual: { kind: 'sets', reps: [8, 8, 8] },
    }
    const full = squat([8, 8, 8], { note: 'Knee' })
    expect(merged(bare, full, 'weight', 'note')).toEqual(bare)
    expect(merged(bare, full)).toEqual(full)
    expect(merged(full, bare)).toEqual(bare)
  })

  it('takes a named answer and keeps the stored numbers', () => {
    expect(merged(squat([8, 8, 8], { status: 'partial' }), squat([6, 6, 6]), 'status')).toEqual(
      squat([6, 6, 6], { status: 'partial' }),
    )
  })

  it('drops the numbers of an item that ends skipped, whichever side skipped it', () => {
    expect(merged(SKIPPED, squat([6, 6, 6], { note: 'Knee' }), 'status')).toEqual({
      ...SKIPPED,
      note: 'Knee',
    })
    expect(merged(squat([8, 8, 8], { note: 'Knee' }), SKIPPED, 'note')).toEqual({
      ...SKIPPED,
      note: 'Knee',
    })
  })

  it('takes the sent answer when a number was changed on an item stored as skipped', () => {
    expect(merged(squat([8, 5, 8]), SKIPPED, 'value1')).toEqual(squat([8, 5, 8]))
    expect(merged(squat([8, 8, 8], {}, '30 kg'), SKIPPED, 'weight')).toEqual(
      squat([8, 8, 8], {}, '30 kg'),
    )
  })

  it('ignores a number named on an item sent as skipped', () => {
    expect(merged(SKIPPED, squat([6, 6, 6]), 'value0', 'weight')).toEqual(squat([6, 6, 6]))
    expect(merged(SKIPPED, squat([6, 6, 6]), 'status', 'value0')).toEqual(SKIPPED)
  })

  it('takes the sent numbers when the stored ones are for another plan', () => {
    expect(merged(squat([8, 8, 8]), squat([8, 8]))).toEqual(squat([8, 8, 8]))
  })

  it('keeps the stored numbers when a done item was sent without any', () => {
    const bare = { itemId: 'squat', status: 'done' } as const
    expect(merged(bare, SKIPPED, 'status')).toEqual(bare)
    expect(merged({ itemId: 'squat', status: 'done' }, squat([6, 6, 6]), 'status')).toEqual(
      squat([6, 6, 6]),
    )
  })

  it('drops the stored numbers when they are named and none were sent', () => {
    const bare = { itemId: 'squat', status: 'done' } as const
    expect(merged(bare, squat([6, 6, 6]), 'weight')).toEqual(bare)
  })

  describe('a circuit', () => {
    const circuit = (rounds: number, partId?: string): CheckInResult => ({
      itemId: 'finisher',
      status: 'done',
      actual: {
        kind: 'circuit',
        rounds,
        ...(partId !== undefined && {
          parts: [{ partId, actual: { kind: 'duration', minutes: 1 } }],
        }),
      },
    })
    const route = routeOf(FINISHER)
    const changed = [{ itemId: 'finisher', fields: ['value0'] }]

    it('keeps the stored parts beside the changed rounds', () => {
      expect(mergeCheckInResults(route, [circuit(2)], [circuit(3, 'press')], changed)).toEqual([
        circuit(2, 'press'),
      ])
    })

    it('takes sent parts over stored ones', () => {
      const plain = [circuit(2, 'press')]
      expect(mergeCheckInResults(route, plain, [circuit(3)], changed)).toEqual(plain)
    })

    it('drops parts the plan no longer has', () => {
      expect(mergeCheckInResults(route, [circuit(2)], [circuit(3, 'gone')], changed)).toEqual([
        circuit(2),
      ])
    })
  })
})

describe('everyChange', () => {
  it('names every field, so the results replace what is stored', () => {
    const sent = [squat([8, 8, 8]), { itemId: 'walk', status: 'skipped' } as const]
    const stored = [
      squat([6, 6, 6], { note: 'Knee' }, '25 kg'),
      { itemId: 'walk', status: 'done', note: 'Slow' } as const,
    ]
    expect(everyChange([sent[1]!])).toEqual([
      { itemId: 'walk', fields: ['status', 'weight', 'note'] },
    ])
    expect(mergeCheckInResults(routeOf(SQUAT, WALK), sent, stored, everyChange(sent))).toEqual(sent)
    expect(checkInChangesSchema.safeParse(everyChange(sent)).success).toBe(true)
  })
})

describe('checkInChangesSchema', () => {
  it.each([
    ['an unknown field', [{ itemId: 'a', fields: ['userId'] }]],
    ['an extra key', [{ itemId: 'a', fields: [], userId: 'u' }]],
    ['one item twice', [everyChange([SKIPPED])[0], everyChange([SKIPPED])[0]]],
  ])('refuses %s', (_label, changed) => {
    expect(checkInChangesSchema.safeParse(changed).success).toBe(false)
  })
})
