import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// An edit of a logged value (docs/agents/goals.md) and of a blocked site
// (docs/agents/site-blocking.md) names what was changed: what it does not name
// keeps what is stored, whichever page stored it, also when two saves arrive
// together. Real Postgres through the Neon shim.

vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/auth', () => ({ auth: vi.fn() }))
vi.mock('@/lib/rate-limit-guard', () => ({ checkRateLimit: vi.fn(async () => 'ok') }))
vi.mock('@/server/viewer-zone', () => ({ getViewerTimeZone: async () => 'UTC' }))

import { eq } from 'drizzle-orm'
import { auth } from '@/auth'
import { db } from '@/db'
import { measureEntries, measures, siteBlockRules, users } from '@/db/schema'
import { BACKFILL_ERROR } from '@/lib/schemas/goals'
import { MAX_RULE_TITLES, SITE_RULE_FULL_ERROR } from '@/lib/site-blocking'
import { saveMeasureEntryChanges } from '@/server/actions/measures'
import { saveSiteRuleChanges } from '@/server/actions/site-blocking'
import { resetDatabase } from '../e2e/support/database'
import { justBefore, restoreFetch } from './support/race'

const OWNER = '7d000000-0000-4000-8000-00000000007d'
const OTHER = '7e000000-0000-4000-8000-00000000007e'
const MEASURE = '7d000000-0000-4000-8000-000000000001'
const ID = '7d000000-0000-4000-8000-000000000002'
const DAY_MS = 86_400_000
const ISO_DATE_LENGTH = 10
const LONG_AGO = '2020-01-01'
const ENTRY_UPDATE = 'update "measure_entries"'
const RULE_UPDATE = 'update "site_block_rules"'

function day(offset: number): string {
  return new Date(Date.now() + offset * DAY_MS).toISOString().slice(0, ISO_DATE_LENGTH)
}

function signIn(id: string): void {
  // auth()'s type is its middleware overload; only the session answer matters here.
  vi.mocked(auth).mockResolvedValue({ user: { id } } as never)
}

beforeAll(async () => {
  await resetDatabase()
  await db.insert(users).values([
    { id: OWNER, email: 'pg-changes-owner@example.test' },
    { id: OTHER, email: 'pg-changes-other@example.test' },
  ])
  await db
    .insert(measures)
    .values({ id: MEASURE, userId: OWNER, name: 'Weight', dimension: 'mass' })
})

beforeEach(() => signIn(OWNER))
afterEach(restoreFetch)

describe('a logged value', () => {
  const AT = new Date(`${LONG_AGO}T06:30:00Z`)
  const save = (changes: object): Promise<unknown> =>
    saveMeasureEntryChanges({ id: ID, ...changes })
  const SAVED = { data: { id: ID } }

  async function stored(): Promise<typeof measureEntries.$inferSelect> {
    const [row] = await db.select().from(measureEntries).where(eq(measureEntries.id, ID))
    return row!
  }

  beforeEach(async () => {
    await db.delete(measureEntries)
    await db.insert(measureEntries).values({
      id: ID,
      userId: OWNER,
      measureId: MEASURE,
      value: 88,
      localDate: LONG_AGO,
      occurredAt: AT,
      source: 'manual',
      note: 'as logged',
    })
  })

  it('keeps every field a save does not name', async () => {
    expect(await save({ value: { amount: 84, unit: 'kg' } })).toEqual(SAVED)
    expect(await save({ note: 'before breakfast' })).toEqual(SAVED)
    expect(await stored()).toMatchObject({
      value: 84,
      note: 'before breakfast',
      localDate: LONG_AGO,
      occurredAt: AT,
    })
    expect(await save({ note: '' })).toEqual(SAVED)
    expect(await save({ date: day(-1) })).toEqual(SAVED)
    expect(await stored()).toMatchObject({
      value: 84,
      note: null,
      localDate: day(-1),
      occurredAt: new Date(`${day(-1)}T12:00:00Z`),
    })
  })

  it('keeps both of two saves that arrive together', async () => {
    const ran = justBefore(ENTRY_UPDATE, () => save({ value: { amount: 84, unit: 'kg' } }))
    expect(await save({ note: 'before breakfast' })).toEqual(SAVED)
    expect(ran()).toBe(true)
    expect(await stored()).toMatchObject({ value: 84, note: 'before breakfast' })
  })

  it('judges the day by the row as it is written', async () => {
    // Already moved there: the entry keeps its place within that day.
    const placed = new Date(`${day(-1)}T08:15:00Z`)
    const move = (localDate: string, occurredAt: Date) => () =>
      db.update(measureEntries).set({ localDate, occurredAt })
    justBefore(ENTRY_UPDATE, move(day(-1), placed))
    expect(await save({ date: day(-1) })).toEqual(SAVED)
    expect((await stored()).occurredAt).toEqual(placed)

    // Moved away from a day past the window: it cannot be put back there.
    await move(LONG_AGO, AT)()
    justBefore(ENTRY_UPDATE, move(day(-1), placed))
    expect(await save({ date: LONG_AGO, note: 'x' })).toEqual({ error: BACKFILL_ERROR })
    expect(await stored()).toMatchObject({ localDate: day(-1), note: 'as logged' })
  })

  it('stores nothing from a whole entry or from another person', async () => {
    const before = await stored()
    const whole = { measureId: MEASURE, value: 70, unit: 'kg', date: day(0), note: 'old copy' }
    expect(await save(whole)).toHaveProperty('error')
    signIn(OTHER)
    expect(await save({ note: 'theirs' })).toEqual({ error: 'Entry not found' })
    expect(await stored()).toEqual(before)
  })
})

describe('a blocked site', () => {
  const save = (changes: object): Promise<unknown> => saveSiteRuleChanges({ id: ID, ...changes })
  const add = (...added: string[]): object => ({ titles: { added, removed: [] } })
  const rule = (domain: string, ...titles: string[]): object => ({
    data: { id: ID, domain, titles },
  })

  async function stored(): Promise<object> {
    const [row] = await db.select().from(siteBlockRules).where(eq(siteBlockRules.id, ID))
    return rule(row!.domain, ...row!.unblockTitles)
  }

  beforeEach(async () => {
    await db.delete(siteBlockRules)
    await db
      .insert(siteBlockRules)
      .values({ id: ID, userId: OWNER, domain: 'example.com', unblockTitles: ['Work'] })
  })

  it('keeps the titles when the site is changed, and the site when a title is', async () => {
    expect(await save(add('Study'))).toEqual(rule('example.com', 'Work', 'Study'))
    expect(await save({ site: 'example.org' })).toEqual(rule('example.org', 'Work', 'Study'))
    expect(await save({ titles: { added: ['Gym'], removed: ['work'] } })).toEqual(
      rule('example.org', 'Study', 'Gym'),
    )
  })

  it('keeps what both of two saves that arrive together did', async () => {
    const ran = justBefore(RULE_UPDATE, () => save({ site: 'example.org', ...add('Study') }))
    const both = rule('example.org', 'Work', 'Study', 'Gym')
    expect(await save(add('Gym'))).toEqual(both)
    expect(ran()).toBe(true)
    expect(await stored()).toEqual(both)

    // A title taken off meanwhile stays off.
    justBefore(RULE_UPDATE, () => save({ titles: { added: [], removed: ['Work'] } }))
    expect(await save(add('Walk'))).toEqual(rule('example.org', 'Study', 'Gym', 'Walk'))
  })

  it('holds the cap on the list as stored', async () => {
    const full = Array.from({ length: MAX_RULE_TITLES }, (_, index) => `Event ${index}`)
    justBefore(RULE_UPDATE, () => db.update(siteBlockRules).set({ unblockTitles: full }))
    expect(await save(add('Study'))).toEqual({ error: SITE_RULE_FULL_ERROR, code: 'invalid' })
    expect(await stored()).toEqual(rule('example.com', ...full))
  })

  it('stores nothing from a whole rule or from another person', async () => {
    expect(await save({ site: 'example.org', titles: [] })).toMatchObject({ code: 'invalid' })
    signIn(OTHER)
    expect(await save(add('Theirs'))).toMatchObject({ code: 'not_found' })
    expect(await stored()).toEqual(rule('example.com', 'Work'))
  })
})
