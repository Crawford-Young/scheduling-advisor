import { describe, expect, it } from 'vitest'
import type { SessionPlan } from '@/lib/schemas/session-plan'
import { readyWalk, type SessionWalk, WALK_REFUSALS, walkItems } from './session-walk'

const PLAN: SessionPlan = {
  routes: [
    {
      id: 'home',
      name: 'Home',
      items: [
        {
          id: 'push',
          name: 'Push-up',
          dose: { kind: 'sets', sets: 3, repsMin: 8, repsMax: 8, restSec: 60 },
          cues: [],
        },
        { id: 'jog', name: 'Jog', dose: { kind: 'duration', minutes: 20 }, cues: [] },
      ],
    },
    {
      id: 'gym',
      name: 'Gym',
      items: [
        // The same item id on another route: refs still tell them apart.
        { id: 'push', name: 'Bench press', dose: { kind: 'duration', minutes: 5 }, cues: [] },
      ],
    },
  ],
}

const WALK: SessionWalk = {
  eventId: '11111111-1111-4111-8111-111111111111',
  title: 'Strength',
  startAt: new Date('2026-12-26T18:00:00Z'),
  endAt: new Date('2026-12-26T19:00:00Z'),
  allDay: false,
  plan: PLAN,
  planVersion: 'a'.repeat(64),
  ownPlan: true,
  inSeries: false,
  checkedIn: false,
}

describe('walkItems', () => {
  it('numbers the items across routes, in plan order', () => {
    expect(walkItems(PLAN).map(({ ref, route, item }) => [ref, route.id, item.name])).toEqual([
      ['i1', 'home', 'Push-up'],
      ['i2', 'home', 'Jog'],
      ['i3', 'gym', 'Bench press'],
    ])
  })
})

describe('readyWalk', () => {
  it('lets a timed, planned session with no check-in through', () => {
    expect(readyWalk(WALK)).toBe(WALK)
  })

  it.each([
    ['a deleted session', null, WALK_REFUSALS.gone],
    ['a session with no time', { ...WALK, startAt: null }, WALK_REFUSALS.untimed],
    ['a session with no plan', { ...WALK, plan: null }, WALK_REFUSALS.noPlan],
    ['a session already checked in', { ...WALK, checkedIn: true }, WALK_REFUSALS.checkedIn],
  ])('refuses %s in plain words', (_name, walk, refusal) => {
    expect(readyWalk(walk)).toEqual({ error: refusal })
  })

  it('says a checked-in session is checked in, whatever became of its plan', () => {
    expect(readyWalk({ ...WALK, plan: null, checkedIn: true })).toEqual({
      error: WALK_REFUSALS.checkedIn,
    })
  })
})
