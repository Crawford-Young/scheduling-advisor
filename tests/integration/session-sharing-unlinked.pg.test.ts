// The sharing chosen for single sessions of a series whose own Google link is
// gone (cybond-specs#64): a disconnect with "remove" ends the series and frees
// its link, and the person can carry the series on as their own. Runs against a
// real Postgres (`just integration`); Google's REST reads and the signed-in
// session are the only fakes.
import { and, eq } from 'drizzle-orm'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/auth', () => ({ auth: vi.fn() }))
vi.mock('@/lib/rate-limit-guard', () => ({ checkRateLimit: vi.fn() }))
const read = vi.hoisted(() => ({
  getGoogleEvent: vi.fn(),
  listGoogleCalendars: vi.fn(),
  listGoogleEvents: vi.fn(),
  listGoogleEventsByUid: vi.fn(),
  listGoogleInstances: vi.fn(),
}))
vi.mock('@/server/services/impl/google-calendar-read', () => read)

import { db } from '@/db'
import { eventSeries, googleEventLinks } from '@/db/schema'
import { createSeriesFor, updateSeriesFor } from '@/server/core/series'
import { mergeSeriesFor, undoSeriesMergeFor } from '@/server/core/series-merge'
import { disconnectImport } from '@/server/google-import/manage'
import {
  at,
  choices,
  clock,
  closed,
  createOwner,
  dates,
  fill,
  hide,
  importShared,
  NEW_YORK,
  OWNER,
  remove,
  restoreFetch,
  RULE,
  saveSeries,
  seriesRow,
  show,
  TH,
  TU,
  WE,
} from './session-sharing-fixture'

const HIDDEN = '2027-01-19'
const OTHER = '2027-01-26'
const NINE = 540
const TEN = 600
const ELEVEN = 660
const MINUTE = 60_000

const originals = async (): Promise<string[]> =>
  (await choices()).map(({ original }) => original.slice(0, HIDDEN.length))

/** An imported series, `HIDDEN` hidden, disconnected with "remove", then carried on by the person. */
async function carriedOn(): Promise<string> {
  await importShared(RULE)
  await hide(HIDDEN)
  await at(() => disconnectImport(OWNER, 'remove', new Date(clock.now)))
  const { id } = await seriesRow()
  const links = db.select().from(googleEventLinks)
  expect(await links.where(eq(googleEventLinks.seriesId, id))).toEqual([])
  clock.now += MINUTE
  expect(await saveSeries({ until: null })).not.toHaveProperty('error')
  await fill()
  expect(await originals()).toEqual([HIDDEN])
  return id
}

beforeAll(createOwner)
beforeEach(() => vi.resetAllMocks())
afterEach(restoreFetch)

describe('a series carried on after a disconnect with "remove"', () => {
  it('keeps the session the person hid', async () => {
    await carriedOn()

    expect(await closed()).toEqual([HIDDEN])
  })

  it('a session shown again stays shown through a new hour and new days', async () => {
    await carriedOn()

    await show(HIDDEN)
    expect(await choices()).toEqual([])
    expect(await saveSeries({ startMinutes: TEN })).not.toHaveProperty('error')
    expect(await closed()).toEqual([])
    expect(await saveSeries({ weekdays: [WE] })).not.toHaveProperty('error')

    expect(await closed()).toEqual([])
  })

  it('one more session hidden there is remembered with the first', async () => {
    await carriedOn()

    await hide(OTHER)
    expect(await originals()).toEqual([HIDDEN, OTHER])
    expect(await saveSeries({ startMinutes: TEN })).not.toHaveProperty('error')

    expect(await closed()).toEqual([HIDDEN, OTHER])
  })
})

describe('a series carried on once its only hidden session is shown again', () => {
  /** `carriedOn`, then the first hidden session is shown and another one hidden. */
  async function hiddenAfter(): Promise<void> {
    await carriedOn()
    await show(HIDDEN)
    expect(await choices()).toEqual([])
    await hide(OTHER)
  }

  it('remembers the next session the person hides', async () => {
    await hiddenAfter()

    expect(await originals()).toEqual([OTHER])
  })

  it('keeps it hidden through new weekdays and back, as a linked series does', async () => {
    const newDaysAndBack = async (): Promise<readonly string[]> => {
      expect(await saveSeries({ weekdays: [WE] })).not.toHaveProperty('error')
      expect(await saveSeries({ weekdays: [TU, WE] })).not.toHaveProperty('error')
      return closed()
    }
    await importShared(RULE)
    await hide(OTHER)
    const linked = await newDaysAndBack()
    expect(linked).toContain(OTHER)

    await hiddenAfter()

    expect(await newDaysAndBack()).toEqual(linked)
  })

  it('keeps it away when it is deleted and the series moves to a new hour, and hidden if it is back', async () => {
    await hiddenAfter()

    await remove(OTHER)
    expect(await saveSeries({ startMinutes: TEN })).not.toHaveProperty('error')
    expect(await dates()).not.toContain(OTHER)

    await db.update(eventSeries).set({ importSkips: null })
    expect(await saveSeries({ startMinutes: NINE })).not.toHaveProperty('error')
    expect(await closed()).toEqual([OTHER])
  })

  it('shows it once the person shows it', async () => {
    await hiddenAfter()

    await show(OTHER)
    expect(await choices()).toEqual([])
    expect(await saveSeries({ weekdays: [WE] })).not.toHaveProperty('error')
    expect(await saveSeries({ weekdays: [TU, WE] })).not.toHaveProperty('error')

    expect(await closed()).toEqual([])
  })
})

describe('merging a series carried on that way', () => {
  /** Merged with a Thursday series of the person's own; the target and the merge. */
  async function merged(source: string): Promise<{ targetId: string; mergeId: string }> {
    const made = await at(() =>
      createSeriesFor(OWNER, {
        title: 'Other',
        freq: 'weekly',
        weekdays: [TH],
        startMinutes: ELEVEN,
        durationMin: 60,
        timeZone: NEW_YORK,
        visibility: 'public',
        locationVisible: true,
      }),
    )
    if ('error' in made) throw new Error(JSON.stringify(made))
    await fill()
    const others = await db.select().from(eventSeries).where(eq(eventSeries.title, 'Other'))
    const result = await at(() =>
      mergeSeriesFor(OWNER, { seriesIds: [source, others[0]!.id], title: 'Both' }),
    )
    if (!('data' in result)) throw new Error(JSON.stringify(result))
    return { targetId: result.data.seriesId, mergeId: result.data.mergeId }
  }

  it('keeps every hidden session hidden, and so does its Undo', async () => {
    const source = await carriedOn()
    await hide(OTHER)

    const { mergeId } = await merged(source)
    await fill()
    expect(await closed()).toEqual([HIDDEN, OTHER])
    clock.now += MINUTE
    expect(await at(() => undoSeriesMergeFor(OWNER, { mergeId }))).not.toHaveProperty('error')
    await fill()
    expect(await closed()).toEqual([HIDDEN, OTHER])
    clock.now += MINUTE
    const own = and(eq(eventSeries.id, source), eq(eventSeries.userId, OWNER))
    expect((await db.select().from(eventSeries).where(own))[0]!.weekdays).toEqual([TU])
    const saved = await at(() => updateSeriesFor(OWNER, { id: source, startMinutes: TEN }))
    expect(saved).not.toHaveProperty('error')

    expect(await closed()).toEqual([HIDDEN, OTHER])
  })
})
