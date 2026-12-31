// scripts/db/session-sharing-count-query.mjs on rows the app itself wrote: a
// series imported by the real sync, shared and hidden through the person's own
// saves, against a real Postgres. Only Google's REST reads are fakes.
import { neon } from '@neondatabase/serverless'
import { beforeAll, beforeEach, expect, it, vi } from 'vitest'

vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
const read = vi.hoisted(() => ({
  getGoogleEvent: vi.fn(),
  listGoogleCalendars: vi.fn(),
  listGoogleEvents: vi.fn(),
  listGoogleEventsByUid: vi.fn(),
  listGoogleInstances: vi.fn(),
}))
vi.mock('@/server/services/impl/google-calendar-read', () => read)

import { STATEMENTS } from '../../scripts/db/session-sharing-count-query.mjs'
import {
  closed,
  createOwner,
  DAY,
  exception,
  hide,
  HOUR,
  instant,
  master,
  NEW_YORK,
  reset,
  RULE,
  saveSeries,
  sync,
} from './session-sharing-fixture'

const SESSION = '2027-01-19'
const SHARED = {
  visibility: 'public',
  locationVisible: true,
  descriptionVisible: true,
  upcomingSharing: 'share',
}

const query = neon(process.env.DATABASE_URL!)

/** Every count above 0. */
async function counts(): Promise<Record<string, number>> {
  const results = await query.transaction(
    STATEMENTS.map((statement) => query.query(statement)),
    { readOnly: true },
  )
  const row = results.at(-1)![0] as Record<string, number>
  return Object.fromEntries(Object.entries(row).filter(([, count]) => count > 0))
}

const movedInGoogle = (): ReturnType<typeof exception> =>
  exception(RULE, SESSION, instant(NEW_YORK, SESSION, RULE.hour) + DAY + HOUR)

beforeAll(createOwner)
beforeEach(async () => {
  vi.resetAllMocks()
  await reset()
  await sync([master(RULE)])
})

it('a series left at the import default counts nothing, a hidden session included', async () => {
  await hide(SESSION)

  expect(await counts()).toEqual({})
})

it('a session hidden in a shared series is an ordinary one', async () => {
  expect(await saveSeries(SHARED)).not.toHaveProperty('error')
  expect(await closed()).toEqual([])
  expect(await counts()).toEqual({})

  await hide(SESSION)

  expect(await counts()).toEqual({ ordinaryOtherSessions: 1, ordinaryOtherSeries: 1, people: 1 })
})

it('a session moved in Google is a moved one, hidden here before the move or not', async () => {
  const moved = { movedDefaultSessions: 1, movedDefaultSeries: 1, people: 1 }
  await saveSeries(SHARED)
  await sync([movedInGoogle()])
  expect(await counts()).toEqual(moved)

  await reset()
  await sync([master(RULE)])
  await saveSeries(SHARED)
  await hide(SESSION)
  await sync([movedInGoogle()])
  expect(await counts()).toEqual(moved)
})

it('a hidden session is counted once the calendar has renamed the series', async () => {
  await saveSeries(SHARED)
  await hide(SESSION)
  await sync([master({ ...RULE, title: 'Swimming' })])

  expect(await counts()).toEqual({ ordinaryOtherSessions: 1, ordinaryOtherSeries: 1, people: 1 })
})
