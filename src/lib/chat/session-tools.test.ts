import { describe, expect, it } from 'vitest'
import type { ToolExecutionOptions } from 'ai'
import { buildSessionTools } from './session-tools'
import type { SessionWalk } from './session-walk'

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
        items: [{ id: 'jog', name: 'Jog', dose: { kind: 'duration', minutes: 20 }, cues: [] }],
      },
    ],
  },
  planVersion: 'v1',
  checkedIn: false,
}

const run = async (walk: SessionWalk | null): Promise<unknown> =>
  buildSessionTools(walk).proposeCheckIn?.execute?.(
    { items: [{ item: 'i1', status: 'done' }] },
    {} as ToolExecutionOptions<never>,
  )

describe('buildSessionTools', () => {
  it('offers one tool, which proposes and writes nothing', async () => {
    expect(Object.keys(buildSessionTools(WALK))).toEqual(['proposeCheckIn'])
    expect(await run(WALK)).toMatchObject({ eventId: WALK.eventId, routeId: 'home' })
  })

  it('lists the same tool when there is nothing to check in, and refuses', async () => {
    expect(Object.keys(buildSessionTools(null))).toEqual(['proposeCheckIn'])
    expect(await run(null)).toEqual({ error: 'This session is no longer on your calendar.' })
  })
})
