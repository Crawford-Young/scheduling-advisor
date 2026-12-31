import { asc, eq } from 'drizzle-orm'
import { vi } from 'vitest'
import { db } from '@/db'
import {
  checkIns,
  events,
  eventSeries,
  googleEventLinks,
  googleImportCalendars,
  sessionSharingChoices,
  users,
} from '@/db/schema'
import type { DetailBlock } from '@/lib/schemas/detail-blocks'
import type { Sharing } from '@/lib/sharing-strictness'
import { deleteEventFor, updateEventFor } from '@/server/core/events'
import { createSeriesFor, updateSeriesFor } from '@/server/core/series'
import { updateSeriesOccurrencesFor } from '@/server/core/series-edit'
import { mergeSeriesFor } from '@/server/core/series-merge'
import { generateEvents } from '@/server/generation'

// Seeded walks of what a person does to a series and its sessions, ending in
// saves of the whole series that change its sharing, some with its rule
// (series-sharing-walk.pg.test.ts). A walk is told by its seed alone.

export const WALK_OWNER = '5a000000-0000-4000-8000-000000001102'
const CAL = 'walk@example.com'
const ZONES = ['UTC', 'Europe/Berlin', 'America/New_York']
const NOW = Date.parse('2027-03-03T12:00:00Z')
const MINUTE_MS = 60_000
const DAY_MS = 86_400_000
const DAY_MINUTES = 1440
const SEED_STEP = 0x6d2b79f5
const SEED_SPREAD = 0x9e3779b1
const UINT32 = 2 ** 32
const LEVELS = ['public', 'friends', 'busy', 'private'] as const
const BLOCKS = ['n1', 'n2']
const STEPS = 12
/** Every how many turns the whole series is saved. */
const SAVE_EVERY = 3
/** The sessions a step picks from: near ones, so that several things happen to one week. */
const NEAR = 14

export type WalkRow = typeof events.$inferSelect

interface Dice {
  readonly below: (limit: number) => number
  readonly pick: <T>(items: readonly T[]) => T
}

/** What the walk saw at one turn, for a comparison of two runs of one seed. */
export interface Turn {
  readonly did: string
  readonly answer: string
  readonly saved: boolean
  readonly now: number
  readonly before: readonly WalkRow[]
  readonly after: readonly WalkRow[]
  readonly rest: unknown
}

/** mulberry32: the same numbers for the same seed on every machine. */
function dice(seed: number): Dice {
  // Its own multiplier, so two seeds never walk one run of numbers a step apart.
  let state = Math.imul(seed + 1, SEED_SPREAD)
  const below = (limit: number): number => {
    state = (state + SEED_STEP) | 0
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state)
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed
    return Math.floor((((mixed ^ (mixed >>> 14)) >>> 0) / UINT32) * limit)
  }
  return { below, pick: (items) => items[below(items.length)]! }
}

function notes(flags: readonly boolean[], text = ''): DetailBlock[] {
  return BLOCKS.map((id, index) => ({
    id,
    kind: 'note',
    text: `${id}${text}`,
    shared: flags[index]!,
  }))
}

const flip = ({ below }: Dice): boolean => below(2) === 0

/** A row without its sharing: two runs of one seed pick the same one by it. */
export function bareRow(row: WalkRow): string {
  return JSON.stringify([
    row.startAt,
    row.endAt,
    row.seriesSlot,
    row.title,
    row.description,
    row.location,
    row.status,
    row.fixed,
    row.movedFromAt,
    row.remindMinutesBefore,
    row.details.map((block) => ({ ...block, shared: undefined })),
  ])
}

async function rowsOf(): Promise<WalkRow[]> {
  const rows = await db
    .select()
    .from(events)
    .where(eq(events.userId, WALK_OWNER))
    .orderBy(asc(events.startAt), asc(events.seriesSlot), asc(events.id))
  const placed = rows.map((row) => ({ row, bare: bareRow(row) }))
  return placed
    .sort((a, b) => +a.row.startAt! - +b.row.startAt! || (a.bare < b.bare ? -1 : 1))
    .map(({ row }) => row)
}

/** The series and the stored choices, with nothing that differs between two runs. */
async function restOf(): Promise<unknown> {
  const series = await db.select().from(eventSeries).where(eq(eventSeries.userId, WALK_OWNER))
  const titles = new Map(series.map(({ id, title }) => [id, title]))
  const choices = await db.select().from(sessionSharingChoices)
  const plain = (value: object, name: unknown): string =>
    JSON.stringify([
      name,
      {
        ...value,
        id: null,
        userId: null,
        seriesId: null,
        mergedIntoId: null,
        createdAt: null,
        updatedAt: null,
      },
    ])
  return {
    series: series.map((row) => plain(row, row.title)).sort(),
    choices: choices.map((row) => plain(row, titles.get(row.seriesId))).sort(),
  }
}

interface Seeded {
  readonly id: string
  readonly slots: boolean
}

async function seedSeries(rolls: Dice): Promise<Seeded> {
  const { below, pick } = rolls
  const daily = below(3) === 0
  const some = [0, 1, 2, 3, 4, 5, 6].filter(() => flip(rolls))
  const weekdays = some.length > 1 ? some : [1, 3, 5]
  const timeZone = pick(ZONES)
  const twice = below(2) === 0
  const created = await createSeriesFor(WALK_OWNER, {
    title: 'Swim',
    description: 'Lanes',
    location: 'Pool',
    freq: daily ? 'daily' : 'weekly',
    ...(daily ? {} : { weekdays }),
    startMinutes: 480 + 30 * below(8),
    durationMin: 30,
    timeZone,
    visibility: pick(LEVELS),
    locationVisible: flip(rolls),
    descriptionVisible: flip(rolls),
    fixed: below(12) === 0,
    details: notes([flip(rolls), flip(rolls)]),
    ...(twice && { slots: [{ slot: 1, startMinutes: 1020, durationMin: 30 }] }),
    ...(below(6) === 0 && { until: new Date(NOW + 30 * DAY_MS).toISOString() }),
  })
  if (!('data' in created)) throw new Error(JSON.stringify(created))
  const { id } = created.data
  if (below(5) === 0) {
    await db.insert(googleEventLinks).values({
      userId: WALK_OWNER,
      calendarId: CAL,
      etag: 'etag',
      googleEventId: `series-${id}`,
      kind: 'series',
      seriesId: id,
    })
    return { id, slots: false }
  }
  if (below(5) !== 0) return { id, slots: true }
  const other = await createSeriesFor(WALK_OWNER, {
    title: 'Row',
    freq: 'weekly',
    weekdays: weekdays.slice(0, 1 + below(weekdays.length)),
    startMinutes: 840,
    durationMin: 30,
    timeZone,
    visibility: pick(LEVELS),
    locationVisible: flip(rolls),
  })
  if (!('data' in other)) throw new Error(JSON.stringify(other))
  const seriesIds = [id, other.data.id]
  const merged = await mergeSeriesFor(WALK_OWNER, { seriesIds, title: 'Both' })
  return 'data' in merged ? { id: merged.data.seriesId, slots: true } : { id, slots: true }
}

/** One thing a person, an import or the night does to a session still to come. */
async function step(rolls: Dice, row: WalkRow): Promise<string> {
  const { below, pick } = rolls
  const kind = pick([
    'within',
    'across',
    'across',
    'deleted',
    'title',
    'sharing',
    'sharing',
    'sharing',
    'checked in',
    'done',
    'fixed',
    'linked',
    'night',
    'night',
  ])
  const edit = (fields: object) => updateEventFor(WALK_OWNER, { id: row.id, ...fields })
  const days = pick([-3, -2, -1, 1, 2, 3, 7])
  const minutes = 15 * (1 + below(8))
  const by = (shift: number): object => ({
    startAt: new Date(+row.startAt! + shift * MINUTE_MS).toISOString(),
    endAt: new Date(+row.endAt! + shift * MINUTE_MS).toISOString(),
  })
  const own = {
    visibility: pick(LEVELS),
    locationVisible: flip(rolls),
    descriptionVisible: flip(rolls),
  }
  const flags = [flip(rolls), flip(rolls)]
  if (kind === 'within') await edit(by(minutes))
  if (kind === 'across') await edit(by(days * DAY_MINUTES + pick([0, minutes])))
  if (kind === 'deleted') await deleteEventFor(WALK_OWNER, { id: row.id })
  if (kind === 'title') await edit({ title: `Own ${below(100)}` })
  if (kind === 'sharing') {
    const details = row.details.map((block, index) => ({ ...block, shared: flags[index] ?? false }))
    await edit({ ...own, details })
  }
  if (kind === 'checked in') {
    await db
      .insert(checkIns)
      .values({ userId: WALK_OWNER, eventId: row.id, occurredAt: new Date(), results: [] })
      .onConflictDoNothing()
  }
  if (kind === 'done') await edit({ status: 'completed' })
  if (kind === 'fixed') await edit({ fixed: !row.fixed })
  if (kind === 'linked') {
    const link = { userId: WALK_OWNER, calendarId: CAL, etag: 'etag', kind: 'event' as const }
    await db
      .insert(googleEventLinks)
      .values({ ...link, googleEventId: row.id, eventId: row.id })
      .onConflictDoNothing()
  }
  if (kind === 'night') {
    vi.setSystemTime(Date.now() + (1 + below(6)) * DAY_MS)
    await generateEvents(WALK_OWNER)
  }
  return kind
}

/** Some of the parts a save can share, each at random. */
function sentSharing(rolls: Dice): Partial<Sharing> & { details?: DetailBlock[] } {
  const { below, pick } = rolls
  const sent = {
    visibility: pick(LEVELS),
    locationVisible: flip(rolls),
    descriptionVisible: flip(rolls),
    details: notes([flip(rolls), flip(rolls)], below(3) === 0 ? ` ${below(100)}` : ''),
  }
  const parts = Object.entries(sent).filter(() => below(3) > 0)
  return Object.fromEntries(parts)
}

/** A save of the whole series: through its form, some with its rule, or "All in series". */
async function saveSeries(
  rolls: Dice,
  { id, slots }: Seeded,
  row: WalkRow,
  extra: object,
): Promise<readonly [string, object]> {
  const { below, pick } = rolls
  const [current] = await db.select().from(eventSeries).where(eq(eventSeries.id, id))
  const series = current!
  const sharing = sentSharing(rolls)
  if (below(3) === 0) {
    const shift = pick([0, 0, 30, -45, DAY_MINUTES]) * MINUTE_MS
    const times = {
      startAt: new Date(+row.startAt! + shift).toISOString(),
      endAt: new Date(+row.endAt! + shift).toISOString(),
    }
    const input = {
      eventId: row.id,
      fields: sharing,
      ...(shift !== 0 && times),
      allowFixed: true,
      ...extra,
    }
    return [
      `ALL ${JSON.stringify({ sharing, shift })}`,
      await updateSeriesOccurrencesFor(WALK_OWNER, input),
    ]
  }
  const weekdays = series.weekdays ?? []
  const day = below(7)
  const without = weekdays.filter((one) => one !== weekdays[day % weekdays.length])
  const added = [...new Set([...weekdays, day])].sort()
  const weekly = weekdays.length > 1
  const time = 480 + 15 * below(20)
  const rule = {
    time: { startMinutes: time },
    length: { durationMin: pick([20, 45]) },
    removed: weekly ? { weekdays: without } : {},
    added: weekly ? { weekdays: added } : {},
    swapped: weekly ? { weekdays: [...new Set([...without, day])].sort() } : {},
    until: { until: pick([null, new Date(Date.now() + (10 + below(60)) * DAY_MS).toISOString()]) },
    slots: slots
      ? {
          expectedSlots: series.slots,
          slots: pick([[], [{ slot: 1, startMinutes: 1080, durationMin: 30 }]]),
        }
      : {},
    weekday: {
      dayVariants: pick([
        [],
        [{ weekday: day, details: notes([flip(rolls), flip(rolls)]) }],
        [{ weekday: day, startMinutes: time, details: notes([flip(rolls), flip(rolls)]) }],
      ]),
    },
    fixed: { fixed: flip(rolls) },
    none: {},
  }
  const kinds = [...(Object.keys(rule) as (keyof typeof rule)[]), 'none', 'none'] as const
  const kind = pick(kinds)
  const input = { ...sharing, ...rule[kind] }
  return [
    `FORM ${kind} ${JSON.stringify(input)}`,
    await updateSeriesFor(WALK_OWNER, { id, ...input, ...extra }),
  ]
}

/** What a save answered, without what differs between two runs. */
function answerOf(answer: object): string {
  return 'error' in answer ? JSON.stringify(answer.error) : 'data'
}

/** The walk of `seed`, its series saves each sent with `extra`. */
export async function sharingWalk(seed: number, extra: object): Promise<Turn[]> {
  vi.useFakeTimers({ toFake: ['Date'], now: NOW })
  await db.delete(users).where(eq(users.id, WALK_OWNER))
  await db
    .insert(users)
    .values({ id: WALK_OWNER, email: 'pg-share@example.test', name: 'W', username: 'pg-share' })
  await db.insert(googleImportCalendars).values({
    userId: WALK_OWNER,
    calendarId: CAL,
    summary: CAL,
    timeZone: 'UTC',
    accessRole: 'owner',
    selected: true,
  })
  const rolls = dice(seed)
  const seeded = await seedSeries(rolls)
  const turns: Turn[] = []
  for (let turn = 0; turn < STEPS; turn += 1) {
    const before = await rowsOf()
    const now = Date.now()
    const ahead = before.filter(
      ({ seriesId, status, startAt }) =>
        seriesId === seeded.id && status === 'pending' && +startAt! > now,
    )
    if (ahead.length === 0) break
    const row = rolls.pick(ahead.slice(0, NEAR))
    const saved = turn % SAVE_EVERY === SAVE_EVERY - 1
    const [did, answer] = saved
      ? await saveSeries(rolls, seeded, row, extra)
      : ([await step(rolls, row), {}] as const)
    turns.push({
      did: `${did} at ${row.startAt!.toISOString()} #${row.seriesSlot}`,
      answer: saved ? answerOf(answer) : '',
      saved,
      now,
      before,
      after: await rowsOf(),
      rest: await restOf(),
    })
  }
  return turns
}
