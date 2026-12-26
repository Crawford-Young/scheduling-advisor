// Random chains of changes to a series with hidden sessions (cybond-specs#66),
// against a real Postgres (`just integration`) through the real sync, the
// person's own writes and the nightly fill. Where a hidden session may stand is
// worked out here from the dates alone, apart from `src/lib/session-sharing.ts`.
import { eq } from 'drizzle-orm'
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

import { db } from '@/db'
import { events, googleEventLinks } from '@/db/schema'
import { deleteEventFor } from '@/server/core/events'
import {
  addDays,
  at,
  clock,
  createOwner,
  dateIn,
  DAY,
  edit,
  exception,
  fill,
  importShared,
  instant,
  LOS_ANGELES,
  master,
  NEW_YORK,
  NOTE,
  onRule,
  OWNER,
  PARIS,
  pick,
  type Random,
  type Rule,
  RULE,
  saveSeries,
  seeded,
  seriesRow,
  sync,
  TOKYO,
  upcoming,
} from './session-sharing-fixture'

/** Seeds of each kind; `SHARING_SEEDS=1-400` plays that range instead. */
const [FIRST_SEED, LAST_SEED] = (process.env.SHARING_SEEDS ?? '1-3').split('-').map(Number)
const SEEDS = Array.from({ length: LAST_SEED! - FIRST_SEED! + 1 }, (_, i) => FIRST_SEED! + i)
const RANDOM_TIMEOUT_MS = 1_800_000
const ZONES = [NEW_YORK, LOS_ANGELES, TOKYO, PARIS] as const
const HOURS = [0, 1, 6, 9, 14, 18, 22, 23] as const
const ALL_DAYS = [0, 1, 2, 3, 4, 5, 6] as const
const MINUTES = 60
/** How long each session is once the day has a second time, so the two never overlap. */
const SHORT_MIN = 25

const KINDS = ['hour', 'zone', 'both', 'weekdays', 'monthly', 'times', 'several'] as const
type Kind = (typeof KINDS)[number]

/** A session's start, its zone and its number among the day's times. */
interface Place {
  readonly at: number
  readonly zone: string
  readonly slot: number
}

interface Hidden {
  readonly origin: Place
  places: readonly Place[]
  readonly part: 'level' | 'location' | 'description' | 'note'
}

/** The rule, and the day's second time (minutes) if it has one. */
interface Times {
  readonly rule: Rule
  readonly second: number | null
}

const HIDE = {
  level: { visibility: 'private' },
  location: { locationVisible: false },
  description: { descriptionVisible: false },
  note: { details: [{ ...NOTE, shared: false }], detailsSharedChanged: [NOTE.id] },
} as const

/** The sessions of the rule on the days around `middle`. */
function sessionsNear({ rule, second }: Times, middle: number): Place[] {
  const { zone } = rule
  return [-2, -1, 0, 1, 2]
    .map((by) => addDays(dateIn(zone, middle), by))
    .filter((date) => onRule(rule, date))
    .flatMap((date) => [
      { at: instant(zone, date, rule.hour), zone, slot: 0 },
      ...(second === null ? [] : [{ at: instant(zone, date, second / MINUTES), zone, slot: 1 }]),
    ])
}

/** Where a session last at `place` stands under a new rule: its instant, else its date. */
function placesAfter(now: Times, place: Place): Place[] {
  const near = sessionsNear(now, place.at)
  const same = near.filter((session) => session.at === place.at)
  if (same.length > 0) return same
  const { zone } = now.rule
  const label = dateIn(place.zone, place.at)
  return near.filter(
    (session) =>
      session.slot === place.slot &&
      (dateIn(place.zone, session.at) === label ||
        dateIn(zone, session.at) === label ||
        dateIn(zone, session.at) === dateIn(zone, place.at)),
  )
}

function firstRule(random: Random, kind: Kind): Rule {
  const rule: Rule = { ...RULE, zone: pick(random, ZONES), hour: pick(random, HOURS) }
  if (kind === 'monthly') return { ...rule, freq: 'MONTHLY', monthDay: pick(random, [8, 14, 20]) }
  if (kind === 'weekdays')
    return {
      ...rule,
      days: pick(random, [
        [1, 3],
        [2, 4, 6],
        [0, 1, 5],
      ]),
    }
  return { ...rule, freq: 'DAILY' }
}

function nextRule(random: Random, kind: Kind, rule: Rule): Rule {
  const hour = pick(random, HOURS)
  const zone = pick(random, ZONES)
  if (kind === 'hour' || kind === 'times') return { ...rule, hour }
  if (kind === 'zone') return { ...rule, zone }
  if (kind === 'weekdays' && random() < 0.5) {
    const day = pick(random, ALL_DAYS)
    const others = rule.days.filter((one) => one !== day)
    if (others.length === rule.days.length) return { ...rule, days: [...others, day].sort() }
    return others.length === 0 ? rule : { ...rule, days: others }
  }
  if (kind === 'monthly' && random() < 0.3) return { ...rule, monthDay: rule.monthDay + 1 }
  return pick<Rule>(random, [
    { ...rule, hour, zone },
    { ...rule, zone },
    { ...rule, hour },
  ])
}

interface Run {
  readonly broken: readonly string[]
  /** How many sessions were checked, so a run that checks nothing fails. */
  readonly checked: number
}

/** One series with one to three hidden sessions, then three to five changes of its rule. */
async function play(seed: number, kind: Kind): Promise<Run> {
  const random = seeded(seed * KINDS.length + KINDS.indexOf(kind))
  let now: Times = { rule: firstRule(random, kind), second: null }
  await importShared(now.rule)
  const log = [`${now.rule.freq} ${now.rule.days.join()} ${now.rule.zone} ${now.rule.hour}h`]
  const hidden: Hidden[] = []
  const broken: string[] = []
  let checked = 0

  /** The rows still where the rule placed them: not cancelled, nor moved by the person. */
  const placed = async () => {
    const stored = await db.select().from(events).where(eq(events.userId, OWNER))
    const slots = new Map(
      stored
        .filter(({ movedFromAt }) => movedFromAt === null)
        .map(({ id, seriesSlot }) => [id, seriesSlot]),
    )
    return (await upcoming()).flatMap((row) => {
      const slot = slots.get(row.id)
      return row.linked || slot === undefined ? [] : [{ ...row, slot }]
    })
  }
  const stands = (row: { readonly at: number }, { places }: Hidden): boolean =>
    places.some((place) => place.at === row.at)
  const check = async (after: string): Promise<void> => {
    log.push(after)
    for (const row of await placed()) {
      for (const one of hidden.filter((held) => stands(row, held))) {
        checked += 1
        const open = one.part === 'level' ? row.level !== 'private' : row[one.part]
        if (open) broken.push(`${after}: ${one.part} of ${new Date(row.at).toISOString()}`)
      }
    }
  }
  const change = async (next: Times, save: () => Promise<unknown>): Promise<void> => {
    await save()
    now = next
    for (const one of hidden) {
      const from = [one.origin, ...one.places]
      const found = from.map((place) => placesAfter(now, place))
      one.places = from.flatMap((place, i) =>
        found[i]!.length > 0 ? found[i]! : place === one.origin ? [] : [place],
      )
    }
    const { rule, second } = now
    await check(`${rule.days.join()} of ${rule.monthDay} ${rule.zone} ${rule.hour}h ${second}`)
  }

  if (kind === 'times') {
    await db.update(googleEventLinks).set({ state: 'detached' })
    const second = pick(random, HOURS) * MINUTES + MINUTES / 2
    const slots = [{ slot: 1, startMinutes: second, durationMin: SHORT_MIN }]
    const saved = await saveSeries({ slots, durationMin: SHORT_MIN, expectedSlots: [] })
    expect(saved).not.toHaveProperty('error')
    now = { ...now, second }
  }
  for (let i = 0; i < (kind === 'several' ? 3 : 1); i += 1) {
    const row = pick(random, (await placed()).slice(0, 20))
    const part = pick(random, ['level', 'level', 'location', 'description', 'note'] as const)
    await edit(row.id, HIDE[part])
    const origin = { at: row.at, zone: now.rule.zone, slot: row.slot }
    hidden.push({ origin, places: [origin], part })
    log.push(`${part} of ${new Date(row.at).toISOString()} hidden`)
  }
  await check('hidden')

  const changes = 3 + Math.floor(random() * 3)
  for (let step = 0; step < changes; step += 1) {
    const between = random()
    const mine = (await placed()).filter((row) => hidden.some((one) => stands(row, one)))
    if (between < 0.25 && kind !== 'times') {
      const { rule } = now
      const cancelled = mine.map((row) => exception(rule, dateIn(rule.zone, row.at), null))
      await sync(cancelled)
      await check('cancelled')
    } else if (between < 0.5) {
      for (const { id } of mine) await at(() => deleteEventFor(OWNER, { id }))
      await check('deleted')
    } else if (between < 0.6) {
      await edit(pick(random, await placed()).id, { title: `Mine ${step}` })
    }
    if (random() < 0.3) {
      clock.now += pick(random, [DAY, 3 * DAY])
      await fill()
      await check('filled')
    }

    const rule = { ...nextRule(random, kind, now.rule), title: `Swim ${step}` }
    if (kind !== 'times') {
      await change({ ...now, rule }, () => sync([master(rule)], random() < 0.3))
    } else if (random() < 0.5) {
      await change({ ...now, rule }, () => saveSeries({ startMinutes: rule.hour * MINUTES }))
    } else {
      const second = pick(random, HOURS) * MINUTES + MINUTES / 2
      const { slots: expectedSlots } = await seriesRow()
      const slots = [{ slot: 1, startMinutes: second, durationMin: SHORT_MIN }]
      await change({ ...now, second }, () => saveSeries({ slots, expectedSlots }))
    }
  }
  clock.now += DAY
  await fill()
  await check('last fill')
  return {
    broken: broken.length === 0 ? [] : [`seed ${seed}: ${broken[0]} [${log.join(' | ')}]`],
    checked,
  }
}

beforeAll(createOwner)
beforeEach(() => {
  vi.resetAllMocks()
})

describe('a hidden session over random chains of changes', () => {
  it.each(KINDS)(
    '%s: stays hidden wherever it stands',
    async (kind) => {
      const broken: string[] = []
      let checked = 0
      for (const seed of SEEDS) {
        const run = await play(seed, kind)
        broken.push(...run.broken)
        checked += run.checked
      }

      expect(broken).toEqual([])
      expect(checked).toBeGreaterThan(0)
    },
    RANDOM_TIMEOUT_MS,
  )
})
