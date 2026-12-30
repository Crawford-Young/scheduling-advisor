// `event_series.was_imported` (cybond-specs#66): what marks a series, and that
// the choices recorded because of it never leave a session shared more than
// without it. Runs against a real Postgres (`just integration`); Google's REST
// reads are the only fake.
import { randomUUID } from 'node:crypto'
import { eq, sql } from 'drizzle-orm'
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/lib/redis', () => ({ redis: { set: async () => 'OK', eval: async () => 1 } }))
const read = vi.hoisted(() => ({
  getGoogleEvent: vi.fn(),
  listGoogleCalendars: vi.fn(),
  listGoogleEvents: vi.fn(),
  listGoogleEventsByUid: vi.fn(),
  listGoogleInstances: vi.fn(),
}))
vi.mock('@/server/services/impl/google-calendar-read', () => read)

import { db } from '@/db'
import {
  accounts,
  connections,
  events,
  eventSeries,
  googleEventLinks,
  googleImportCalendars,
  users,
} from '@/db/schema'
import { syncGoogleAccount } from '@/lib/google-account-sync'
import { isStricter } from '@/lib/sharing-strictness'
import { saveConnection } from '@/server/connections/store'
import { deleteEventFor, updateEventFor } from '@/server/core/events'
import { createSeriesFor } from '@/server/core/series'
import { disconnectImport, setImportCalendarSelected } from '@/server/google-import/manage'
import {
  at,
  choices,
  clock,
  createOwner,
  DAY,
  dateIn,
  FR,
  fill,
  hide,
  HOUR,
  importShared,
  master,
  NEW_YORK,
  NOTE,
  OWNER,
  pick,
  type Random,
  type Row,
  RULE,
  saveSeries,
  seeded,
  seriesRow,
  show,
  sync,
  TH,
  TU,
  upcoming,
  WE,
  weekly,
} from './session-sharing-fixture'

const OTHER_PERSON = '64000000-0000-4000-8000-000000000066'
const CAL = 'person@example.com'
const OTHER_CAL = 'team@example.com'
const MINUTE = 60_000
const HIDDEN = '2027-01-19'
const LATER = '2027-01-26'
const CONNECTED_SCOPE = 'openid https://www.googleapis.com/auth/calendar.events.owned'

/** Seeds of each kind; `SHARING_SEEDS=1-400` plays that range instead. */
const [FIRST_SEED, LAST_SEED] = (process.env.SHARING_SEEDS ?? '1-3').split('-').map(Number)
const SEEDS = Array.from({ length: LAST_SEED! - FIRST_SEED! + 1 }, (_, i) => FIRST_SEED! + i)
const RANDOM_TIMEOUT_MS = 1_800_000

const marked = async (): Promise<boolean> => (await seriesRow()).wasImported

/** Reads as a series from before the column: false, whatever it was. */
async function unmark(): Promise<void> {
  await db.update(eventSeries).set({ wasImported: false })
}

/** A series as `userId`'s own row, named by a link of `kind` where one is given. */
async function planted(
  userId: string,
  link?: Partial<typeof googleEventLinks.$inferInsert>,
): Promise<string> {
  const id = randomUUID()
  await db.insert(eventSeries).values({
    id,
    userId,
    title: 'Row',
    startsAt: new Date(clock.now),
    freq: 'weekly',
    weekdays: [FR],
    startMinutes: 600,
    durationMin: 60,
    timeZone: NEW_YORK,
  })
  if (link !== undefined) {
    await db
      .insert(googleImportCalendars)
      .values({ userId, calendarId: link.calendarId ?? CAL, summary: 'Own', accessRole: 'owner' })
      .onConflictDoNothing()
    await db.insert(googleEventLinks).values({
      userId,
      calendarId: CAL,
      googleEventId: id,
      kind: 'series',
      state: 'active',
      etag: '"1"',
      seriesId: id,
      ...link,
    })
  }
  return id
}

/** `id`'s mark and the instant of its last stamp, to the microsecond. */
async function stampOf(id: string): Promise<unknown> {
  const { rows } = await db.execute(
    sql`select was_imported, updated_at::text from event_series where id = ${id}`,
  )
  return rows[0]
}

beforeAll(async () => {
  await createOwner()
  await db.insert(users).values({ id: OTHER_PERSON, email: 'pg-66@example.test' })
})
beforeEach(async () => {
  vi.resetAllMocks()
  await db.delete(googleEventLinks)
  await db.delete(googleImportCalendars)
  await db.delete(eventSeries).where(eq(eventSeries.userId, OTHER_PERSON))
  await db.delete(connections)
  await db.delete(accounts)
})

describe('a series is marked as imported', () => {
  it('when an import makes it', async () => {
    await importShared(RULE)

    expect(await marked()).toBe(true)
  })

  it('by the deselect of the calendar whose links name it, active or detached', async () => {
    await importShared(RULE)
    await unmark()
    const { id } = await seriesRow()
    const detached = await planted(OWNER, { state: 'detached' })
    const others = [
      await planted(OWNER),
      await planted(OWNER, { calendarId: OTHER_CAL }),
      await planted(OTHER_PERSON, {}),
    ]
    const before = await Promise.all([id, detached].map(stampOf))
    const untouched = await Promise.all(others.map(stampOf))

    await at(() => setImportCalendarSelected(OWNER, CAL, false, new Date(clock.now)))

    const now = await Promise.all([id, detached].map(stampOf))
    expect(now).toEqual(before.map((row) => ({ ...(row as object), was_imported: true })))
    expect(await Promise.all(others.map(stampOf))).toEqual(untouched)
  })

  it.each(['keep', 'remove'] as const)('by a disconnect with "%s"', async (mode) => {
    await importShared(RULE)
    await unmark()
    const linked = await planted(OWNER, { calendarId: OTHER_CAL })
    const others = [await planted(OWNER), await planted(OTHER_PERSON, {})]
    const untouched = await Promise.all(others.map(stampOf))

    await at(() => disconnectImport(OWNER, mode, new Date(clock.now)))

    const rows = await db.select().from(eventSeries).where(eq(eventSeries.wasImported, true))
    expect(rows).toHaveLength(2)
    expect(rows.map((row) => row.id)).toContain(linked)
    expect(await Promise.all(others.map(stampOf))).toEqual(untouched)
  })

  it.each([
    ['takes another one’s place', 'google-other', true],
    ['is the one already connected', 'google-new', false],
  ])('by a sign-in with the calendar only where it %s', async (_case, held, marks) => {
    await importShared(RULE)
    await unmark()
    const signIn = { type: 'oidc' as const, provider: 'google', providerAccountId: 'google-new' }
    await db.insert(accounts).values({ userId: OWNER, ...signIn, scope: 'openid' })
    await db.insert(connections).values({
      userId: OWNER,
      provider: 'google',
      providerAccountId: held,
      status: 'reconnect_needed',
      scopes: CONNECTED_SCOPE,
    })

    await syncGoogleAccount({
      ...signIn,
      access_token: 'at',
      refresh_token: 'rt',
      scope: CONNECTED_SCOPE,
    })

    expect(await marked()).toBe(marks)
  })

  it.each([
    ['takes another one’s place', 'google-other', true],
    ['is the one already connected', 'google-new', false],
  ])('by a new connection only where it %s', async (_case, held, marks) => {
    await importShared(RULE)
    await unmark()
    await db.insert(accounts).values({
      userId: OWNER,
      type: 'oidc',
      provider: 'google',
      providerAccountId: 'google-new',
      scope: 'openid',
    })
    await db.insert(connections).values({
      userId: OWNER,
      provider: 'google',
      providerAccountId: held,
      status: 'reconnect_needed',
      scopes: CONNECTED_SCOPE,
    })

    const saved = await saveConnection({
      userId: OWNER,
      provider: 'google',
      providerAccountId: 'google-new',
      accessToken: 'at',
      refreshToken: 'rt',
      expiresAt: null,
      scopes: CONNECTED_SCOPE,
    })

    expect(saved).toBe(true)
    expect(await marked()).toBe(marks)
  })

  it('by the next choice saved for it, where only stored choices are left', async () => {
    await importShared(RULE)
    await hide(HIDDEN)
    await db.delete(googleEventLinks)
    await unmark()

    await show(HIDDEN)

    expect(await choices()).toEqual([])
    expect(await marked()).toBe(true)
    await hide(LATER)
    expect(await choices()).toHaveLength(1)
  })

  it('never by the person’s own saves of a series of theirs', async () => {
    await importShared(RULE)
    await db.delete(events).where(eq(events.userId, OWNER))
    await db.delete(eventSeries).where(eq(eventSeries.userId, OWNER))
    const created = await at(() =>
      createSeriesFor(OWNER, {
        title: 'Own',
        freq: 'weekly',
        weekdays: [TU],
        startMinutes: 540,
        durationMin: 60,
        timeZone: NEW_YORK,
        visibility: 'public',
        locationVisible: true,
      }),
    )
    expect(created).not.toHaveProperty('error')
    await fill()

    await hide(HIDDEN)
    await show(HIDDEN)
    expect(await saveSeries({ weekdays: [TU, WE] })).not.toHaveProperty('error')
    await hide(LATER)

    expect(await marked()).toBe(false)
    expect(await choices()).toEqual([])
  })
})

/** What the import's links are once the changes begin. */
const KINDS = ['linked', 'kept', 'deselected', 'removed'] as const
type Kind = (typeof KINDS)[number]

interface Step {
  readonly name: string
  readonly run: () => Promise<unknown>
}

const DAYS = [[TU], [WE], [TU, WE], [TU, TH], [WE, FR]] as const
const LEVELS = ['public', 'friends', 'busy', 'private'] as const
const HOURS = [8, 9, 14, 20] as const
/** How far ahead a step picks a session. */
const REACH = 8
const STEPS = 8

/** A step on one session: the `index`th still to come. */
function onSession(name: string, index: number, run: (row: Row) => Promise<unknown>): Step {
  return {
    name: `${name} #${index}`,
    run: async () => {
      const row = (await upcoming())[index]
      return row && run(row)
    },
  }
}

const editRow = (fields: object) => (row: Row) =>
  at(() => updateEventFor(OWNER, { id: row.id, ...fields }))

function seriesStep(random: Random, kind: Kind, step: number): Step {
  const title = `Swim ${step}`
  const days = pick(random, DAYS)
  const hour = pick(random, HOURS)
  const wait = pick(random, [0, DAY, 3 * DAY])
  return pick<Step>(random, [
    { name: `days ${days.join()}`, run: () => saveSeries({ weekdays: [...days] }) },
    { name: `hour ${hour}`, run: () => saveSeries({ startMinutes: hour * 60 }) },
    { name: 'title', run: () => saveSeries({ title }) },
    {
      name: `wait ${wait / DAY}`,
      run: () => {
        clock.now += wait
        return fill()
      },
    },
    kind === 'linked'
      ? {
          name: `import ${days.join()} ${hour}`,
          run: () => sync([master(weekly(days, { hour, title }))]),
        }
      : { name: `days ${days.join()}`, run: () => saveSeries({ weekdays: [...days] }) },
  ])
}

function sessionStep(random: Random): Step {
  const index = Math.floor(random() * REACH)
  const hour = pick(random, HOURS)
  return pick<Step>(random, [
    onSession('title', index, editRow({ title: 'Mine' })),
    onSession('delete', index, (row) => at(() => deleteEventFor(OWNER, { id: row.id }))),
    onSession('move', index, (row) => {
      const startAt = row.at + (hour - 12) * HOUR + 30 * MINUTE
      return editRow({
        startAt: new Date(startAt).toISOString(),
        endAt: new Date(startAt + HOUR).toISOString(),
      })(row)
    }),
  ])
}

function sharingStep(random: Random): Step {
  const index = Math.floor(random() * REACH)
  const level = pick(random, LEVELS)
  const note = { details: [{ ...NOTE, shared: false }], detailsSharedChanged: [NOTE.id] }
  return pick<Step>(random, [
    onSession('hide', index, editRow({ visibility: 'private', locationVisible: false })),
    onSession('hide', index, editRow({ visibility: 'private' })),
    onSession('note', index, editRow(note)),
    onSession('show', index, editRow({ visibility: 'public', locationVisible: true })),
    onSession('show', 0, editRow({ visibility: 'public', locationVisible: true })),
    onSession(level, index, editRow({ visibility: level })),
  ])
}

async function begin(kind: Kind): Promise<void> {
  await importShared(weekly([TU, WE]))
  const now = (): Date => new Date(clock.now)
  if (kind === 'kept') await at(() => disconnectImport(OWNER, 'keep', now()))
  if (kind === 'deselected') await at(() => setImportCalendarSelected(OWNER, CAL, false, now()))
  if (kind !== 'removed') return
  await at(() => disconnectImport(OWNER, 'remove', now()))
  clock.now += MINUTE
  expect(await saveSeries({ until: null })).not.toHaveProperty('error')
  await fill()
}

/** Plays `steps`; with the mark, or as if there were none. The sessions after each step. */
async function play(kind: Kind, steps: readonly Step[], mark: boolean): Promise<Row[][]> {
  await begin(kind)
  const after: Row[][] = []
  for (const { run } of steps) {
    if (!mark) await unmark()
    await run()
    after.push(await upcoming())
  }
  return after
}

const placesOf = (rows: readonly Row[]): string[] =>
  rows.map((row) => new Date(row.at).toISOString()).sort()

const sharingOf = ({ at: start, level, location, description, note }: Row): string =>
  [dateIn(NEW_YORK, start), start, level, location, description, note].join(' ')

/** Whether `row` shares any part `than` does not. */
const sharesMore = (row: Row, than: Row): boolean =>
  isStricter(than.level, row.level) ||
  (['location', 'description', 'note'] as const).some((part) => row[part] && !than[part])

describe('over random changes', () => {
  it.each(KINDS)(
    '%s: no session is shared more than without the mark',
    async (kind) => {
      const looser: string[] = []
      let stricter = 0
      let compared = 0
      for (const seed of SEEDS) {
        const random = seeded(seed * KINDS.length + KINDS.indexOf(kind))
        const steps = Array.from({ length: STEPS }, (_, i) => {
          const which = random()
          if (which < 0.45) return sharingStep(random)
          return which < 0.65 ? sessionStep(random) : seriesStep(random, kind, i)
        })
        const without = await play(kind, steps, false)
        const withMark = await play(kind, steps, true)
        for (const [i, rows] of withMark.entries()) {
          const said = `seed ${seed}: ${steps
            .slice(0, i + 1)
            .map(({ name }) => name)
            .join(' | ')}`
          expect(placesOf(rows), said).toEqual(placesOf(without[i]!))
          for (const row of rows) {
            const twins = without[i]!.filter((one) => one.at === row.at)
            compared += 1
            // Two at one instant: no looser than the strictest pairing allows.
            if (twins.every((one) => sharesMore(row, one)))
              looser.push(`${said}: ${sharingOf(row)}`)
            if (twins.every((one) => sharesMore(one, row))) stricter += 1
          }
        }
      }

      if (process.env.SHARING_SEEDS)
        process.stdout.write(
          `${kind}: ${compared} compared, ${stricter} stricter, ${looser.length} looser\n`,
        )
      expect(looser).toEqual([])
      expect(compared).toBeGreaterThan(0)
      if (kind !== 'removed') expect(stricter).toBe(0)
    },
    RANDOM_TIMEOUT_MS,
  )

  it.each(KINDS)(
    '%s: with no session’s sharing changed, every level is as without the mark',
    async (kind) => {
      let compared = 0
      for (const seed of SEEDS) {
        const random = seeded(seed * KINDS.length + KINDS.indexOf(kind))
        const steps = Array.from({ length: STEPS }, (_, i) => {
          const which = random()
          if (which < 0.4) return sessionStep(random)
          if (which < 0.85) return seriesStep(random, kind, i)
          const visibility = pick(random, LEVELS)
          return { name: `series ${visibility}`, run: () => saveSeries({ visibility }) }
        })
        const without = await play(kind, steps, false)
        const withMark = await play(kind, steps, true)

        const said = `seed ${seed}: ${steps.map(({ name }) => name).join(' | ')}`
        const lines = (rows: readonly Row[]): string[] => rows.map(sharingOf).sort()
        expect(withMark.map(lines), said).toEqual(without.map(lines))
        expect(await choices(), said).toEqual([])
        compared += withMark.flat().length
      }

      expect(compared).toBeGreaterThan(0)
    },
    RANDOM_TIMEOUT_MS,
  )
})
