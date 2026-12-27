import { describe, expect, it } from 'vitest'
import { applyPlanChange, parsePlanChangeProposal } from './plan-change'
import { buildPlanChangeProposal, planContentVersion } from './plan-change-proposal'
import { type SessionWalk, WALK_REFUSALS } from './session-walk'

const WALK: SessionWalk = {
  eventId: '11111111-1111-4111-8111-111111111111',
  title: 'Strength',
  startAt: new Date('2026-12-26T18:00:00Z'),
  endAt: null,
  allDay: false,
  plan: {
    routes: [
      {
        id: 'home',
        name: 'Home',
        items: [
          { id: 'jog', name: 'Jog', dose: { kind: 'duration', minutes: 20 }, cues: [] },
          { id: 'plank', name: 'Plank', dose: { kind: 'hold', holds: 2, holdSec: 30 }, cues: [] },
        ],
      },
    ],
  },
  planVersion: 'v1',
  ownPlan: true,
  inSeries: false,
  checkedIn: false,
}
const SWAP = { changes: [{ item: 'i1', action: 'swap' as const, name: 'Swim', minutes: 15 }] }

describe('buildPlanChangeProposal', () => {
  it('makes a card of the change, tied to the session, its start and its plan', () => {
    const proposal = buildPlanChangeProposal(WALK, SWAP)
    if ('error' in proposal) throw new Error(proposal.error)
    expect(parsePlanChangeProposal(proposal)).toEqual(proposal)
    expect(proposal).toMatchObject({
      eventId: WALK.eventId,
      title: 'Strength',
      startAt: '2026-12-26T18:00:00.000Z',
      planVersion: 'v1',
      change: SWAP,
      lines: [{ before: 'Jog: 20 min', after: 'Swim: 15 min' }],
    })
    expect(proposal).not.toHaveProperty('plan')
  })

  it('names the plan its own ids make, so the save can tell it is there already', () => {
    const proposal = buildPlanChangeProposal(WALK, SWAP)
    if ('error' in proposal) throw new Error(proposal.error)
    expect(proposal.newIds).toHaveLength(1)
    const again = applyPlanChange(WALK.plan!, proposal.change, proposal.newIds)
    if ('error' in again) throw new Error(again.error)
    expect(planContentVersion(again.plan)).toBe(proposal.afterVersion)
    expect(planContentVersion(WALK.plan)).not.toBe(proposal.afterVersion)
  })

  it('passes a refusal on, and makes no id for a change with no swap', () => {
    expect(buildPlanChangeProposal(WALK, {})).toHaveProperty('error')
    expect(
      buildPlanChangeProposal(WALK, { changes: [{ item: 'i2', action: 'drop' }] }),
    ).toMatchObject({ newIds: [] })
    expect(buildPlanChangeProposal(WALK, { order: ['i2', 'i1'] })).toMatchObject({
      newIds: [],
      order: { before: ['Jog', 'Plank'], after: ['Plank', 'Jog'] },
    })
  })

  it.each([
    ['gone', null, WALK_REFUSALS.gone],
    ['checked in', { ...WALK, checkedIn: true }, WALK_REFUSALS.checkedIn],
    ['with no plan', { ...WALK, plan: null }, WALK_REFUSALS.noPlan],
  ])('refuses a session %s', (_name, walk, error) => {
    expect(buildPlanChangeProposal(walk, SWAP)).toEqual({ error })
  })
})
