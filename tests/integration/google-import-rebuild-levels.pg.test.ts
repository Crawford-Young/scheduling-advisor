// How Google Calendar import keeps each session's sharing when an imported
// series is rebuilt (docs/agents/google-import.md, "A Google update never
// loosens a session"), against a real Postgres (`just integration`) through
// the real sync, the person's own edits and the nightly generation. Only
// Google's REST reads are fakes.
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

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

import { eq } from 'drizzle-orm'
import { db } from '@/db'
import { events, eventSeries, googleEventLinks, googleImportCalendars, users } from '@/db/schema'
import type { DetailBlock } from '@/lib/schemas/detail-blocks'
import type { Visibility } from '@/lib/schemas/visibility'
import { updateEventFor } from '@/server/core/events'
import { generateEvents } from '@/server/generation'
import { syncGoogleCalendar } from '@/server/google-import/sync'
import { resetDatabase } from '../e2e/support/database'

const OWNER = '6b000000-0000-4000-8000-00000000006b'
const CAL = 'person@example.com'
const NEW_YORK = 'America/New_York'
const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR
const WEEK = 7 * DAY
/** A Tuesday, before that day's session. */
const START = Date.parse('2027-01-05T10:00:00Z')
/** The Monday the weeks are counted from: week 0 is the next one after `START`. */
const WEEK_0 = Date.parse('2027-01-11T00:00:00Z')
const WEEKDAYS = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'] as const
/** Loosest first. */
const LEVELS: readonly Visibility[] = ['public', 'friends', 'busy', 'private']
const NOTE: readonly DetailBlock[] = [{ id: 'n1', kind: 'note', text: 'Bring water', shared: true }]
const OPEN = {
  visibility: 'public',
  locationVisible: true,
  descriptionVisible: true,
  details: [...NOTE],
} as const

/** What Google does with a series' moved sessions when the series itself changes. */
const FORMS = ['cancels', 'cancels later', 'keeps', 'omits', 'puts back'] as const
type Form = (typeof FORMS)[number]

interface Rule {
  readonly zone: string
  readonly hour: number
  readonly weekday: number
  readonly title: string
  readonly weeks?: number
}
/** One step of a run. `with` leaves the change for the next sync to list. */
type Step =
  | { readonly do: 'move'; readonly week: number; readonly hours: number; readonly with?: true }
  | { readonly do: 'cancel'; readonly week: number; readonly with?: true }
  | {
      readonly do: 'change'
      readonly to: Partial<Rule>
      readonly form: Form
      readonly full?: boolean
    }
  | { readonly do: 'share'; readonly week: number; readonly level: Visibility }
  | { readonly do: 'wait'; readonly ms: number }
  | { readonly do: 'fill' }

interface Row {
  readonly id: string
  readonly week: number
  readonly level: Visibility
  readonly linked: boolean
  readonly location: boolean
  readonly description: boolean
  readonly note: boolean
}
interface Outcome {
  /** Sessions a sync or a fill wrote looser than the person's last word on their week. */
  readonly looser: readonly string[]
  /** Unlinked ones not at the series' level, in a week no session was ever moved in or tightened. */
  readonly changed: readonly string[]
  readonly rows: readonly Row[]
}

const RULE: Rule = { zone: NEW_YORK, hour: 9, weekday: 2, title: 'Swim' }
const rank = (level: Visibility): number => LEVELS.indexOf(level)
const iso = (at: number): string => new Date(at).toISOString().replace('.000Z', 'Z')
const weekOf = (at: number): number => Math.floor((at - WEEK_0) / WEEK)

/** `zone`'s offset from UTC at `at`, in ms. */
function offset(zone: string, at: number): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: zone,
    hourCycle: 'h23',
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
  }).formatToParts(at)
  const of = (type: string): number => Number(parts.find((p) => p.type === type)!.value)
  return Date.UTC(of('year'), of('month') - 1, of('day'), of('hour'), of('minute')) - at
}

/** Where `rule`'s session of `week` stands. */
function sessionAt(rule: Rule, week: number): number {
  const wall = WEEK_0 + week * WEEK + (rule.weekday - 1) * DAY + rule.hour * HOUR
  return wall - offset(rule.zone, wall - offset(rule.zone, wall))
}

let stamp = 0
const etag = (): string => `"${(stamp += 1)}"`

function masterItem(rule: Rule): object {
  const at = sessionAt(rule, 0)
  const count = rule.weeks === undefined ? '' : `;COUNT=${rule.weeks}`
  return {
    id: 'swim',
    etag: etag(),
    status: 'confirmed',
    summary: rule.title,
    location: 'The pool',
    description: 'Two lengths',
    iCalUID: 'swim@example',
    start: { dateTime: iso(at), timeZone: rule.zone },
    end: { dateTime: iso(at + HOUR), timeZone: rule.zone },
    recurrence: [`RRULE:FREQ=WEEKLY;BYDAY=${WEEKDAYS[rule.weekday]}${count}`],
  }
}

/** One session's own item: moved to `at`, or cancelled when null. */
function sessionItem(original: number, at: number | null, rule: Rule): object {
  return {
    id: `swim_${iso(original).replace(/[-:]/g, '')}`,
    etag: etag(),
    recurringEventId: 'swim',
    originalStartTime: { dateTime: iso(original), timeZone: rule.zone },
    ...(at === null
      ? { status: 'cancelled' }
      : {
          status: 'confirmed',
          summary: rule.title,
          iCalUID: 'swim@example',
          start: { dateTime: iso(at) },
          end: { dateTime: iso(at + HOUR) },
        }),
  }
}

async function at<T>(now: number, run: () => Promise<T>): Promise<T> {
  vi.useFakeTimers({ toFake: ['Date'], now })
  try {
    return await run()
  } finally {
    vi.useRealTimers()
  }
}

async function upcoming(now: number): Promise<Row[]> {
  const rows = await db.select().from(events).where(eq(events.userId, OWNER))
  const links = await db.select().from(googleEventLinks).where(eq(googleEventLinks.userId, OWNER))
  const linked = new Set(links.map((link) => link.eventId))
  return rows
    .filter((row) => row.startAt!.getTime() > now)
    .sort((a, b) => a.startAt!.getTime() - b.startAt!.getTime())
    .map((row) => ({
      id: row.id,
      week: weekOf(row.startAt!.getTime()),
      level: row.visibility,
      linked: linked.has(row.id),
      location: row.locationVisible,
      description: row.descriptionVisible,
      note: row.details.some((block) => block.shared),
    }))
}

/**
 * Plays `steps` on a weekly series the person shared in full, each sync and
 * fill followed by a look at every session it wrote. A session that is gone from
 * a week the series is made through took its level with it, so the person's word
 * on it ends there. The person sets every session of a week alike; an imported
 * one left on a day the series no longer has is no session of the series', and
 * alone it says nothing of them. Only a session the series has made so far is
 * moved or cancelled: one past its mark has no place to keep yet.
 */
async function play(steps: readonly Step[], first: Partial<Rule> = {}): Promise<Outcome> {
  await db.delete(googleImportCalendars).where(eq(googleImportCalendars.userId, OWNER))
  await db.delete(events).where(eq(events.userId, OWNER))
  await db.delete(eventSeries).where(eq(eventSeries.userId, OWNER))
  await db.insert(googleImportCalendars).values({
    userId: OWNER,
    calendarId: CAL,
    summary: CAL,
    timeZone: NEW_YORK,
    accessRole: 'owner',
    selected: true,
  })
  let rule: Rule = { ...RULE, ...first }
  let now = START
  let next: object[] = []
  /** The organiser's own changes, by week: where the session was, and where it is now. */
  const moved = new Map<number, { readonly original: number; readonly at: number | null }>()
  const said = new Map<number, Visibility>()
  const touched = new Set<number>()
  const looser: string[] = []
  const changed: string[] = []

  /** The imported sessions standing on a day the series no longer has. */
  const apart = new Set<string>()
  const sync = async (items: readonly object[], full = false): Promise<void> => {
    if (full) await db.update(googleImportCalendars).set({ syncToken: null })
    read.listGoogleEvents.mockResolvedValueOnce({
      kind: 'events',
      // Google lists an item once, as it last stands.
      events: [...new Map(items.map((item) => [(item as { id: string }).id, item])).values()],
      nextSyncToken: etag(),
    })
    const result = await at(now, () => syncGoogleCalendar(OWNER, CAL, new Date(now)))
    expect(result).toMatchObject({ kind: 'synced' })
  }
  /** How far the series is made (its mark). */
  const through = async (): Promise<number> => {
    const [stored] = await db.select().from(eventSeries).where(eq(eventSeries.userId, OWNER))
    return stored!.generatedThrough!.getTime()
  }
  const look = async (before: readonly Row[], index: number): Promise<void> => {
    const was = new Map(before.map((row) => [row.id, row.level]))
    const after = await upcoming(now)
    for (const row of after) {
      const word = said.get(row.week)
      const text = `step ${index}, week ${row.week}: ${row.level}`
      if (word && was.get(row.id) !== row.level && rank(row.level) < rank(word)) looser.push(text)
      if (!word && !row.linked && !touched.has(row.week) && row.level !== 'public')
        changed.push(text)
    }
    const mark = await through()
    for (const week of said.keys())
      if (
        sessionAt(rule, week) < mark &&
        !after.some((row) => row.week === week && !apart.has(row.id))
      )
        said.delete(week)
  }

  await sync([masterItem(rule)])
  await db.update(eventSeries).set({ ...OPEN, details: [...NOTE] })
  await db.update(events).set({ ...OPEN, details: [...NOTE] })
  for (const [index, step] of steps.entries()) {
    const before = await upcoming(now)
    if (step.do === 'wait') now += step.ms
    if (step.do === 'share') {
      const rows = before.filter((row) => row.week === step.week)
      const hidden = step.level === 'private' && { locationVisible: false }
      for (const { id } of rows)
        await at(now, () => updateEventFor(OWNER, { id, visibility: step.level, ...hidden }))
      if (rows.some((row) => !apart.has(row.id))) said.set(step.week, step.level)
    }
    if (step.do === 'move' || step.do === 'cancel') {
      const original = moved.get(step.week)?.original ?? sessionAt(rule, step.week)
      if (original <= now || original > (await through())) continue
      const to = step.do === 'move' ? original + step.hours * HOUR : null
      moved.set(step.week, { original, at: to })
      touched.add(step.week)
      next.push(sessionItem(original, to, rule))
      if (step.with) continue
      await sync(next)
      next = []
      await look(before, index)
    }
    if (step.do === 'change') {
      const otherDay = step.to.weekday !== undefined && step.to.weekday !== rule.weekday
      rule = { ...rule, ...step.to }
      const now_ = now
      const upcomingMoves = [...moved].filter(([, { original }]) => original > now_)
      const items = (back: boolean): object[] =>
        upcomingMoves.map(([, { original }]) => sessionItem(original, back ? original : null, rule))
      const later = step.form === 'cancels later' ? items(false) : []
      const same =
        step.form === 'cancels' ? items(false) : step.form === 'puts back' ? items(true) : []
      const kept = step.form === 'keeps' ? [...moved.values()] : []
      const listed = step.full ? kept.map((m) => sessionItem(m.original, m.at, rule)) : next
      await sync([masterItem(rule), ...listed, ...same], step.full)
      if (step.form !== 'keeps') for (const [week] of upcomingMoves) moved.delete(week)
      next = later
      if (otherDay) for (const row of await upcoming(now)) if (row.linked) apart.add(row.id)
      await look(before, index)
    }
    if (step.do === 'fill') {
      if (next.length > 0) await sync(next)
      next = []
      await at(now, () => generateEvents(OWNER))
      await look(before, index)
    }
  }
  return { looser, changed, rows: await upcoming(now) }
}

beforeAll(async () => {
  await resetDatabase()
  await db.insert(users).values({
    id: OWNER,
    email: 'pg-rebuild@example.test',
    name: 'Owner',
    username: 'pg_rebuild',
  })
})

beforeEach(() => {
  vi.resetAllMocks()
  read.listGoogleCalendars.mockResolvedValue([])
  read.listGoogleEventsByUid.mockResolvedValue([])
  read.listGoogleInstances.mockResolvedValue([])
})

const FILLS: readonly Step[] = [
  { do: 'fill' },
  { do: 'wait', ms: WEEK },
  { do: 'fill' },
  { do: 'wait', ms: WEEK },
  { do: 'fill' },
]
/** The changes that move every session, each from its own first rule. */
const CHANGES: readonly (readonly [string, Partial<Rule>, Partial<Rule>])[] = [
  ['hour', {}, { hour: 14 }],
  ['zone', { hour: 0 }, { zone: 'America/Los_Angeles', hour: 9 }],
  ['weekday', {}, { weekday: 3 }],
]
const PRIVATE_WEEK_1: Step = { do: 'share', week: 1, level: 'private' }

describe('a session the organiser moved keeps its sharing when the series changes', () => {
  const cases = FORMS.flatMap((form) =>
    CHANGES.flatMap(([name, first, to]) =>
      [false, true].map((full) => ({ form, name, first, to, full })),
    ),
  )
  it.each(cases)(
    'Google $form it with a new $name (full list: $full)',
    async ({ form, first, to, full }) => {
      const steps: Step[] = [
        PRIVATE_WEEK_1,
        { do: 'move', week: 1, hours: 3 },
        { do: 'change', to, form, full },
        ...FILLS,
      ]
      const { looser, changed } = await play(steps, first)

      expect(looser).toEqual([])
      expect(changed).toEqual([])
    },
  )

  it('holds its place, description and note back too, and no other session', async () => {
    const { rows } = await play([
      PRIVATE_WEEK_1,
      { do: 'move', week: 1, hours: 3 },
      { do: 'change', to: { hour: 14 }, form: 'cancels' },
    ])

    expect(rows.find((row) => row.week === 1)).toMatchObject({
      level: 'private',
      location: false,
      description: false,
      note: false,
      linked: false,
    })
    const others = rows.filter((row) => row.week !== 1)
    expect(others.length).toBeGreaterThan(1)
    expect(others.every((row) => row.level === 'public' && row.location && row.note)).toBe(true)
  })

  it('keeps the level the person set on the moved session', async () => {
    const { rows } = await play([
      { do: 'move', week: 1, hours: 3 },
      { do: 'share', week: 1, level: 'busy' },
      { do: 'change', to: { hour: 14 }, form: 'cancels' },
    ])

    expect(rows.find((row) => row.week === 1)).toMatchObject({ level: 'busy', linked: false })
  })
})

describe('a session cancelled in the sync that changes the series', () => {
  it.each(CHANGES)('a new %s: its week comes back as strict', async (_, first, to) => {
    const steps: Step[] = [
      PRIVATE_WEEK_1,
      { do: 'cancel', week: 1, with: true },
      { do: 'change', to, form: 'keeps' },
    ]
    expect((await play(steps, first)).looser).toEqual([])
  })

  it.each(CHANGES)('a new %s: so does one moved before', async (_, first, to) => {
    const steps: Step[] = [
      PRIVATE_WEEK_1,
      { do: 'move', week: 1, hours: 3 },
      { do: 'cancel', week: 1, with: true },
      { do: 'change', to, form: 'keeps' },
    ]
    expect((await play(steps, first)).looser).toEqual([])
  })
})

describe('the last session made so far', () => {
  /** Three weeks in, the fill's eight-week mark is week 10's Tuesday, 10:00 UTC (06:00 in New York). */
  const FILLED: readonly Step[] = [{ do: 'wait', ms: 3 * WEEK }, { do: 'fill' }]
  const EDGES: readonly (readonly [string, Partial<Rule>, Partial<Rule>])[] = [
    ['hour', { hour: 4 }, { hour: 9 }],
    ['zone', { hour: 0 }, { zone: 'America/Los_Angeles', hour: 9 }],
    ['weekday', { hour: 4 }, { weekday: 3 }],
  ]
  it.each(EDGES)('stays as strict when a new %s puts it past the mark', async (_, first, to) => {
    const steps: Step[] = [
      ...FILLED,
      { do: 'share', week: 10, level: 'private' },
      { do: 'change', to, form: 'cancels' },
      ...FILLS,
    ]
    const { looser, rows } = await play(steps, first)

    expect(looser).toEqual([])
    expect(rows.filter((row) => row.week === 10)).toEqual([
      expect.objectContaining({ level: 'private', location: false }),
    ])
  })

  it.each(EDGES)('so does one the organiser moved, with a new %s', async (_, first, to) => {
    const steps: Step[] = [
      ...FILLED,
      { do: 'share', week: 10, level: 'private' },
      { do: 'move', week: 10, hours: 1 },
      { do: 'change', to, form: 'cancels' },
      ...FILLS,
    ]
    expect((await play(steps, first)).looser).toEqual([])
  })
})

describe('a new session takes the series’ own level', () => {
  it('when a fill reaches a new week', async () => {
    const { rows } = await play([
      PRIVATE_WEEK_1,
      { do: 'share', week: 6, level: 'private' },
      ...FILLS,
    ])

    expect(rows.filter((row) => row.week > 6).map((row) => row.level)).toEqual(['public', 'public'])
  })

  it('when the organiser makes the series longer', async () => {
    const { rows } = await play(
      [
        PRIVATE_WEEK_1,
        { do: 'share', week: 3, level: 'private' },
        { do: 'change', to: { weeks: 7 }, form: 'keeps' },
      ],
      { weeks: 4 },
    )

    expect(rows.map((row) => [row.week, row.level])).toEqual([
      [0, 'public'],
      [1, 'private'],
      [2, 'public'],
      [3, 'private'],
      [4, 'public'],
      [5, 'public'],
      [6, 'public'],
    ])
  })
})

/** Runs of each random test; `REBUILD_SEEDS=1-400` plays that range instead. */
const [FIRST_SEED, LAST_SEED] = (process.env.REBUILD_SEEDS ?? '1-40').split('-').map(Number)
const RANDOM_TIMEOUT_MS = 1_800_000

/** Twelve to twenty random steps, the person's own only when `sharing`. */
function randomSteps(seed: number, sharing: boolean): Step[] {
  let state = Math.imul(seed, 2654435761) >>> 0
  const random = (): number => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32
  }
  const pick = <T>(from: readonly T[]): T => from[Math.floor(random() * from.length)]!
  const focus = [Math.floor(random() * 9), Math.floor(random() * 9)]
  let waited = 0
  const steps: Step[] = []
  const count = 12 + Math.floor(random() * 9)
  for (let i = 0; i < count; i += 1) {
    const kind = random()
    const week = pick(focus) + Math.floor(waited / WEEK)
    const later = random() < 0.25 ? { with: true as const } : {}
    const full = random() < 0.2
    const form = pick(FORMS)
    const level = pick(['private', 'private', 'busy', 'friends', 'public'] as const)
    const ms = pick([HOUR + 7 * MINUTE, DAY, 2 * DAY, WEEK, WEEK + 3 * HOUR + MINUTE])
    const hours = pick([-20, -3, 0, 0, 1, 3, 5, 15, 24])
    const zone = pick([NEW_YORK, 'America/Los_Angeles', 'Asia/Tokyo', 'Europe/Paris'])
    const hour = pick([0, 6, 9, 14, 20])
    const weekday = pick([2, 3, 4])
    if (kind < 0.22) steps.push({ do: 'move', week, hours, ...later })
    else if (kind < 0.28) steps.push({ do: 'cancel', week, ...later })
    else if (kind < 0.37) steps.push({ do: 'change', to: { hour }, form, full })
    else if (kind < 0.43) steps.push({ do: 'change', to: { zone, hour }, form, full })
    else if (kind < 0.49) steps.push({ do: 'change', to: { weekday }, form, full })
    else if (kind < 0.54)
      steps.push({ do: 'change', to: { title: `Swim ${i}` }, form: 'keeps', full })
    else if (kind < 0.67) {
      waited += ms
      steps.push({ do: 'wait', ms })
    } else if (kind < 0.78) steps.push({ do: 'fill' })
    else if (sharing) steps.push({ do: 'share', week, level })
  }
  return [...steps, { do: 'fill' }, { do: 'wait', ms: 2 * WEEK }, { do: 'fill' }]
}

describe('any order of changes', () => {
  const seeds = Array.from({ length: LAST_SEED! - FIRST_SEED! + 1 }, (_, i) => FIRST_SEED! + i)

  it(
    'writes no session looser than the person left it',
    async () => {
      const broken: string[] = []
      for (const seed of seeds) {
        const { looser } = await play(randomSteps(seed, true))
        if (looser.length > 0) broken.push(`seed ${seed}: ${looser.join('; ')}`)
      }
      expect(broken).toEqual([])
    },
    RANDOM_TIMEOUT_MS,
  )

  it(
    'leaves every other session at the series’ level when the person set none',
    async () => {
      const broken: string[] = []
      for (const seed of seeds) {
        const { changed } = await play(randomSteps(seed, false))
        if (changed.length > 0) broken.push(`seed ${seed}: ${changed.join('; ')}`)
      }
      expect(broken).toEqual([])
    },
    RANDOM_TIMEOUT_MS,
  )
})
