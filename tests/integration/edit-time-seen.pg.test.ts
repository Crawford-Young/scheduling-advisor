import { beforeAll, describe, expect, it, vi } from 'vitest'

// A changed time saved with the time its form saw, against a real Postgres
// (docs/agents/testing-and-qa.md, "Postgres integration tests"): each of the
// three saves writes only while that is still the stored time. Only
// `next/cache` and `server-only` are mocked.

vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))

import { eq } from 'drizzle-orm'
import { db } from '@/db'
import { events } from '@/db/schema'
import { TIME_CHANGED_ELSEWHERE, type EventTime } from '@/lib/time-changed'
import { updateEventFor } from '@/server/core/events'
import { updateSeriesDayFor, updateSeriesOccurrencesFor } from '@/server/core/series-edit'
import {
  at,
  NEW_HOUR,
  OWNER,
  resetOwner,
  seedSeries,
  seriesRow,
  sessionOn,
  sessionsOf,
  START_HOUR,
} from './series-sharing-fixture'

const EDITED = 3
const ELSEWHERE_HOUR = 20
const TITLE = 'Long walk'
const NEW_LOCATION = 'Harbour'

function timeAt(hour: number): EventTime {
  return {
    startAt: at(EDITED, hour).toISOString(),
    endAt: at(EDITED, hour + 1).toISOString(),
    allDay: false,
  }
}

const OPENED = timeAt(START_HOUR)
const ELSEWHERE = timeAt(ELSEWHERE_HOUR)
const TYPED = timeAt(NEW_HOUR)

interface Save {
  readonly name: string
  readonly save: (eventId: string, timeSeen?: EventTime) => Promise<object>
}

const span = { startAt: TYPED.startAt!, endAt: TYPED.endAt! }
const SAVES: readonly Save[] = [
  {
    name: '"This event"',
    save: (id, timeSeen) => updateEventFor(OWNER, { id, title: TITLE, ...TYPED, timeSeen }),
  },
  {
    name: '"All in series"',
    save: (eventId, timeSeen) =>
      updateSeriesOccurrencesFor(OWNER, { eventId, fields: { title: TITLE }, ...span, timeSeen }),
  },
  {
    name: '"Every <Weekday>"',
    save: (eventId, timeSeen) =>
      updateSeriesDayFor(OWNER, { eventId, title: TITLE, ...span, timeSeen }),
  },
]

beforeAll(resetOwner)

/** The session's time and place, saved from somewhere else. */
async function changeElsewhere(id: string): Promise<void> {
  await db
    .update(events)
    .set({
      startAt: new Date(ELSEWHERE.startAt!),
      endAt: new Date(ELSEWHERE.endAt!),
      location: NEW_LOCATION,
    })
    .where(eq(events.id, id))
}

describe.each(SAVES)('$name with the time its form saw', ({ save }) => {
  it('writes nothing and answers the stored time when that was changed since', async () => {
    const seriesId = await seedSeries()
    const { id } = await sessionOn(seriesId, EDITED)
    await changeElsewhere(id)
    const sessions = await sessionsOf(seriesId)
    const series = await seriesRow(seriesId)

    expect(await save(id, OPENED)).toEqual({ error: TIME_CHANGED_ELSEWHERE, current: ELSEWHERE })

    expect(await sessionsOf(seriesId)).toEqual(sessions)
    expect(await seriesRow(seriesId)).toEqual(series)
  })

  it.each([
    ['sent again with the stored time', ELSEWHERE],
    ['sent without one', undefined],
  ])('saves the change %s, and keeps the place set elsewhere', async (_how, timeSeen) => {
    const seriesId = await seedSeries()
    const { id } = await sessionOn(seriesId, EDITED)
    await changeElsewhere(id)

    expect(await save(id, timeSeen)).toHaveProperty('data')

    const [saved] = await db.select().from(events).where(eq(events.id, id))
    expect(saved).toMatchObject({
      title: TITLE,
      location: NEW_LOCATION,
      startAt: at(EDITED, NEW_HOUR),
      endAt: at(EDITED, NEW_HOUR + 1),
    })
  })
})

it('"Every <Weekday>" with no time writes nothing over a time changed since either', async () => {
  const seriesId = await seedSeries()
  const { id } = await sessionOn(seriesId, EDITED)
  await changeElsewhere(id)
  const sessions = await sessionsOf(seriesId)
  const series = await seriesRow(seriesId)

  expect(await updateSeriesDayFor(OWNER, { eventId: id, title: TITLE, timeSeen: OPENED })).toEqual({
    error: TIME_CHANGED_ELSEWHERE,
    current: ELSEWHERE,
  })

  expect(await sessionsOf(seriesId)).toEqual(sessions)
  expect(await seriesRow(seriesId)).toEqual(series)
})
