/** Made-up plans for the tests of this folder. */
import type { EventDetail, Plan, PlanItem } from '@/pure/types'

export const calfRaise: PlanItem = {
  id: 'calf-raise',
  name: 'Calf raise',
  dose: { kind: 'sets', sets: 3, repsMin: 10, repsMax: 12, restSec: 60 },
  cues: ['Rise slowly', 'Pause at the top'],
}

export const deadBug: PlanItem = {
  id: 'dead-bug',
  name: 'Dead bug',
  dose: { kind: 'sets', sets: 2, repsMin: 6, repsMax: 6, restSec: 0 },
  cues: [],
}

export const wallSit: PlanItem = {
  id: 'wall-sit',
  name: 'Wall sit',
  dose: { kind: 'hold', holds: 2, holdSec: 30, restSec: 20 },
  cues: ['Back flat on the wall'],
  diagram: { shapes: [{ kind: 'circle', cx: 50, cy: 20, r: 8 }] },
}

export const armCircles: PlanItem = {
  id: 'arm-circles',
  name: 'Arm circles',
  dose: { kind: 'duration', minutes: 1 },
  cues: [],
}

export const kitchenCircuit: PlanItem = {
  id: 'kitchen-circuit',
  name: 'Kitchen circuit',
  dose: {
    kind: 'circuit',
    rounds: 2,
    restSec: 30,
    parts: [
      {
        id: 'counter-push',
        name: 'Counter push',
        dose: { kind: 'sets', sets: 1, repsMin: 8, repsMax: 8, restSec: 0 },
        cues: ['Hands wide'],
        diagram: { shapes: [{ kind: 'line', x1: 10, y1: 80, x2: 90, y2: 40 }] },
      },
      { id: 'tiptoe', name: 'Tiptoe hold', dose: { kind: 'hold', holds: 1, holdSec: 15 } },
    ],
  },
  cues: ['No break between the two'],
}

export function planOf(...items: readonly PlanItem[]): Plan {
  return { routes: [{ id: 'only', name: 'Only', items }] }
}

export const twoRoutes: Plan = {
  routes: [
    { id: 'long', name: 'Long version', items: [calfRaise, wallSit, armCircles] },
    { id: 'quick', name: 'Quick version', items: [deadBug] },
  ],
}

export function eventWith(plan: Plan | null, fields: Partial<EventDetail> = {}): EventDetail {
  return {
    id: 'event-1',
    title: 'Garage session',
    startAt: '2027-03-02T16:00:00.000Z',
    endAt: '2027-03-02T16:45:00.000Z',
    allDay: false,
    status: 'pending',
    fixed: false,
    tracked: true,
    seriesId: 'series-1',
    location: null,
    hasPlan: plan !== null,
    checkIn: null,
    color: null,
    colorHex: null,
    description: null,
    plan,
    ...fields,
  }
}
