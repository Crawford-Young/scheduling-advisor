// The sharing a person chose for one session of an imported series stays with
// it whatever the calendar's organiser does next (cybond-specs#64), against a
// real Postgres (`just integration`) through the real sync, the person's own
// writes and the nightly fill. Only Google's REST reads are fakes. Hidden dates
// are read off the calendar: January 2027 begins on a Friday, so the Tuesdays
// are the 5th, 12th, 19th and 26th.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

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

import {
  addDays,
  beforeRequest,
  choices,
  clock,
  closed,
  createOwner,
  dateIn,
  DAY,
  edit,
  exception,
  fill,
  FR,
  hide,
  HOUR,
  importShared,
  instant,
  LOS_ANGELES,
  master,
  MO,
  NEW_YORK,
  onRule,
  OWNER,
  PARIS,
  remove,
  restoreFetch,
  rowOn,
  type Rule,
  RULE,
  SA,
  saveSeries,
  seriesRow,
  show,
  START,
  SU,
  sync,
  TH,
  TOKYO,
  trySync,
  TU,
  upcoming,
  WE,
  WEEK,
  weekly,
} from './session-sharing-fixture'
import { updateEventFor } from '@/server/core/events'

const jan = (day: number): string => `2027-01-${String(day).padStart(2, '0')}`
const HIDDEN = jan(19)

beforeAll(createOwner)
beforeEach(() => {
  vi.resetAllMocks()
})
afterEach(restoreFetch)

/** A change the organiser makes, as a new rule and the zone its dates are read in. */
const CHANGES: readonly (readonly [string, Partial<Rule>, readonly string[]])[] = [
  ['hour', { hour: 14 }, [HIDDEN]],
  ['zone', { zone: LOS_ANGELES, hour: 9 }, [HIDDEN]],
  // Tuesday is gone: the Wednesday on each side of the 19th.
  ['weekday', { days: [WE] }, [jan(13), jan(20)]],
]

async function change(rule: Rule, full = false): Promise<void> {
  await sync([master(rule)], full)
}

const retitled = (rule: Rule): Rule => ({ ...rule, title: `${rule.title}.` })

describe('case 1: hidden, moved by the organiser, then the series changes', () => {
  it.each(CHANGES)('a new %s', async (_, to, hidden) => {
    await importShared(RULE)
    await hide(HIDDEN)
    await sync([exception(RULE, HIDDEN, instant(NEW_YORK, HIDDEN, 12))])

    const next = { ...RULE, ...to }
    // The retimed series drops the moved session in the same sync.
    await sync([master(next), exception(RULE, HIDDEN, null)])

    expect(await closed(next.zone)).toEqual(hidden)
  })
})

describe('case 2: hidden, cancelled by the organiser, then the series is retimed', () => {
  it.each(CHANGES)('a new %s in a later sync', async (_, to, hidden) => {
    await importShared(RULE)
    await hide(HIDDEN)
    await sync([exception(RULE, HIDDEN, null)])

    const next = { ...RULE, ...to }
    await change(next, true)

    expect(await closed(next.zone)).toEqual(hidden)
  })

  // The cancelled row still stands when this run reads the series, so on a new
  // weekday its level counts for every date that had no session, as a rebuild's
  // floors always have it.
  it.each(CHANGES)('a new %s in the same sync', async (kind, to, hidden) => {
    await importShared(RULE)
    await hide(HIDDEN)

    const next = { ...RULE, ...to }
    await sync([master(next), exception(RULE, HIDDEN, null)])
    await change(retitled(next), true)

    const all = (await upcoming()).map(({ at }) => dateIn(next.zone, at))
    expect(await closed(next.zone)).toEqual(kind === 'weekday' ? all : hidden)
  })
})

describe('case 3: the person deletes the hidden session, then the series changes', () => {
  const kinds: readonly (readonly [string, Partial<Rule>, readonly string[]])[] = [
    ['title', { title: 'Lengths' }, [HIDDEN]],
    ...CHANGES,
  ]
  it.each(kinds)('a new %s', async (_, to, hidden) => {
    await importShared(RULE)
    await hide(HIDDEN)
    await remove(HIDDEN)

    const next = { ...RULE, ...to }
    await change(next)

    expect(await closed(next.zone)).toEqual(hidden)
  })

  it('the person’s own change of weekday holds it too', async () => {
    await importShared(RULE)
    await hide(HIDDEN)
    await remove(HIDDEN)

    expect(await saveSeries({ weekdays: [WE] })).not.toHaveProperty('error')

    expect(await closed()).toEqual([jan(13), jan(20)])
  })
})

interface ZoneRename {
  readonly name: string
  readonly from: Rule
  readonly to: Rule
  readonly now: number
  /** The hidden session, by its date in the old zone. */
  readonly hidden: string
  /** Where it stands, by its date in the new zone. */
  readonly after: string
}

const tokyoMonday = weekly([MO], { zone: TOKYO })
const daily = (zone: string, hour: number): Rule => ({ ...RULE, freq: 'DAILY', zone, hour })

/** Cases 4 and 7: a new zone that puts the same session on another date, or an hour off. */
const RENAMES: readonly ZoneRename[] = [
  {
    name: 'Monday 09:00 Tokyo to Sunday 19:00 New York',
    from: tokyoMonday,
    to: weekly([SU], { hour: 19 }),
    now: Date.parse('2027-01-28T03:00:00Z'),
    hidden: '2027-02-08',
    after: '2027-02-07',
  },
  {
    name: 'daily 20:00 New York to 02:00 Paris',
    from: daily(NEW_YORK, 20),
    to: daily(PARIS, 2),
    now: START,
    hidden: HIDDEN,
    after: jan(20),
  },
  {
    name: 'daily 09:00 Tokyo to 19:00 New York',
    from: daily(TOKYO, 9),
    to: daily(NEW_YORK, 19),
    now: START,
    hidden: HIDDEN,
    after: jan(18),
  },
  {
    name: 'Monday 09:00 Tokyo to Sunday 20:00 New York',
    from: tokyoMonday,
    to: weekly([SU], { hour: 20 }),
    now: START,
    hidden: jan(18),
    after: jan(17),
  },
  {
    name: 'daily 09:00 Tokyo to 20:00 New York',
    from: daily(TOKYO, 9),
    to: daily(NEW_YORK, 20),
    now: START,
    hidden: HIDDEN,
    after: jan(18),
  },
]

describe('cases 4 and 7: a zone change after a title edit', () => {
  async function hidden(scenario: ZoneRename): Promise<void> {
    await importShared(scenario.from, scenario.now)
    await hide(scenario.hidden, scenario.from.zone)
    await change(retitled(scenario.from))
  }

  it.each(RENAMES)('$name keeps the session hidden', async (scenario) => {
    await hidden(scenario)

    await change(scenario.to)

    expect(await closed(scenario.to.zone)).toContain(scenario.after)
  })

  it.each(RENAMES)('$name, the hidden session deleted first', async (scenario) => {
    await hidden(scenario)
    await remove(scenario.hidden, scenario.from.zone)

    await change(scenario.to)

    expect(await closed(scenario.to.zone)).toContain(scenario.after)
  })
})

interface WeekdayChange {
  readonly name: string
  readonly from: readonly number[]
  readonly to: readonly number[]
  readonly hidden: string
  /** Every session of the new rule one to six days either side of the hidden one. */
  readonly either: readonly string[]
}

/** Cases 5 and 6. */
const WEEKDAY_CHANGES: readonly WeekdayChange[] = [
  {
    name: 'TU,TH to MO,WE',
    from: [TU, TH],
    to: [MO, WE],
    hidden: HIDDEN,
    either: [13, 18, 20, 25].map(jan),
  },
  {
    name: 'TU,TH,SA to MO,WE,FR',
    from: [TU, TH, SA],
    to: [MO, WE, FR],
    hidden: HIDDEN,
    either: [13, 15, 18, 20, 22, 25].map(jan),
  },
  { name: 'SU to MO', from: [SU], to: [MO], hidden: jan(24), either: [jan(18), jan(25)] },
  { name: 'MO to SU', from: [MO], to: [SU], hidden: jan(25), either: [jan(24), jan(31)] },
]

describe('cases 5 and 6: other weekdays after a title edit', () => {
  async function hidden({ from, hidden: date }: WeekdayChange): Promise<void> {
    await importShared(weekly(from))
    await hide(date)
    await change(retitled(weekly(from)))
  }

  it.each(WEEKDAY_CHANGES)('$name keeps the sessions beside it hidden', async (scenario) => {
    await hidden(scenario)

    await change(weekly(scenario.to))

    expect(await closed()).toEqual(expect.arrayContaining([...scenario.either]))
  })

  it.each(WEEKDAY_CHANGES)('$name, the hidden session deleted first', async (scenario) => {
    await hidden(scenario)
    await remove(scenario.hidden)

    await change(weekly(scenario.to))

    expect(await closed()).toEqual(scenario.either)
  })
})

describe('case 8: one weekday at a time, Tuesday round to Monday', () => {
  async function steps(): Promise<void> {
    for (const day of [WE, TH, FR, SA, SU, MO]) await change(weekly([day]))
  }

  it('keeps both Mondays beside the hidden Tuesday', async () => {
    await importShared(RULE)
    await hide(HIDDEN)

    await steps()

    expect(await closed()).toEqual(expect.arrayContaining([jan(18), jan(25)]))
  })

  it('and only those two when the hidden session is gone', async () => {
    await importShared(RULE)
    await hide(HIDDEN)
    await remove(HIDDEN)

    await steps()

    expect(await closed()).toEqual([jan(18), jan(25)])
  })
})

describe('case 9: a moved session put back, then edited without a sharing change', () => {
  const edits: readonly (readonly [string, object])[] = [
    ['reminder', { remindMinutesBefore: 30 }],
    ['Fixed', { fixed: true }],
    ['title', { title: 'My swim' }],
  ]
  it.each(edits)('a new %s then a new weekday hides nothing', async (_, fields) => {
    await importShared(RULE)
    await sync([exception(RULE, HIDDEN, instant(NEW_YORK, HIDDEN, 12))])
    const later = { ...RULE, hour: 14 }
    // Put back: the retimed series drops the moved session.
    await sync([master(later), exception(RULE, HIDDEN, null)])
    await edit((await rowOn(HIDDEN)).id, fields)

    await change({ ...later, days: [WE] })

    expect(await closed()).toEqual([])
  })
})

describe('case 10: a moved session and a new weekday, no sharing change by anyone', () => {
  it('leaves only the moved one private', async () => {
    await importShared(RULE)
    await sync([exception(RULE, HIDDEN, instant(NEW_YORK, HIDDEN, 12))])

    await change(weekly([WE]))

    expect(await closed()).toEqual([HIDDEN])
  })
})

describe('case 11: a session from past the eight-week mark', () => {
  it('stays hidden when a later fill reaches its week', async () => {
    // Ten weeks after the first session of the test: past the mark.
    const far = '2027-03-09'
    const inside = instant(NEW_YORK, '2027-02-24', 9)
    await importShared(RULE)
    await sync([exception(RULE, far, inside)])
    // Already private as imported: choosing private is a choice all the same.
    await hide('2027-02-24')
    const later = { ...RULE, hour: 14 }
    // Put back: the retimed series drops the moved session.
    await sync([master(later), exception(RULE, far, null)])

    clock.now += 2 * WEEK
    await fill()

    expect(await closed()).toEqual([far])
  })
})

/** The hidden Tuesday cancelled by the organiser: only the stored choice holds it now. */
async function cancelledHidden(rule: Rule = RULE, now: number = START): Promise<void> {
  await importShared(rule, now)
  await hide(HIDDEN)
  await sync([exception(rule, HIDDEN, null)])
}

describe('N1: a tie holds one session each side, and the next change follows the original', () => {
  it('holds two Wednesdays, then two Thursdays', async () => {
    await cancelledHidden()

    await change(weekly([WE]))
    expect(await closed()).toEqual([jan(13), jan(20)])

    await change(weekly([TH]))
    expect(await closed()).toEqual([jan(14), jan(21)])
  })
})

describe('N2: the sessions held for a tie are kept', () => {
  it('holds a deleted neighbour when both weekdays come back', async () => {
    await importShared(RULE, Date.parse('2027-01-14T12:00:00Z'))
    await hide(HIDDEN)
    await remove(HIDDEN)

    await change(weekly([WE]))
    expect(await closed()).toEqual([jan(20)])
    await remove(jan(20))

    await change(weekly([TU, WE]))
    expect(await closed()).toEqual([HIDDEN, jan(20)])
  })
})

describe('N3: opening a neighbour once the original’s date is past', () => {
  it('records nothing on a past date and leaves the later Tuesdays open', async () => {
    await cancelledHidden()
    await change(weekly([WE]))
    expect(await closed()).toEqual([jan(13), jan(20)])
    clock.now = Date.parse('2027-01-19T18:00:00Z')

    await show(jan(20))

    expect(await choices()).toEqual([])
    await change(RULE)
    expect(await closed()).toEqual([])
  })
})

describe('N4: several weekdays replaced', () => {
  it('SA,SU to MO–FR holds each weekday within six days', async () => {
    await importShared(weekly([SA, SU]))
    await hide(jan(23))
    await remove(jan(23))

    await change(weekly([MO, TU, WE, TH, FR]))

    expect(await closed()).toEqual([18, 19, 20, 21, 22, 25, 26, 27, 28, 29].map(jan))
  })

  it('MO,TU to TH,FR does the same', async () => {
    await importShared(weekly([MO, TU]))
    await hide(HIDDEN)
    await remove(HIDDEN)

    await change(weekly([TH, FR]))

    expect(await closed()).toEqual([14, 15, 21, 22].map(jan))
  })
})

describe('N5: a sharing save that lands while an import is writing', () => {
  async function syncWith(
    rule: Rule,
    save: () => Promise<void>,
  ): Promise<{ readonly outcome: object; readonly ran: boolean }> {
    // The sync's writes are the only batch it sends.
    const ran = beforeRequest(
      (statements, batch) =>
        batch && statements.some((statement) => /^(with|insert|update|delete)/i.test(statement)),
      save,
    )
    const outcome = await trySync([master(rule)])
    restoreFetch()
    return { outcome, ran: ran() }
  }

  it.each([
    ['title', retitled(RULE)],
    ['hour', { ...RULE, hour: 14 }],
  ])('a hide during a sync with a new %s: nothing written, then held', async (_, next) => {
    await importShared(RULE)
    const before = await seriesRow()

    const run = await syncWith(next, () => hide(HIDDEN))

    expect(run.ran).toBe(true)
    expect(run.outcome).not.toMatchObject({ kind: 'synced' })
    expect(await seriesRow()).toMatchObject({
      title: before.title,
      startMinutes: before.startMinutes,
    })
    await change(next)
    expect(await closed()).toEqual([HIDDEN])
  })

  it('a loosening during a sync: nothing written, then open', async () => {
    await importShared(RULE)
    await hide(HIDDEN)
    const next = retitled(RULE)

    const run = await syncWith(next, () => show(HIDDEN))

    expect(run.ran).toBe(true)
    expect(run.outcome).not.toMatchObject({ kind: 'synced' })
    expect((await seriesRow()).title).toBe(RULE.title)
    await change(next)
    expect(await closed()).toEqual([])
  })

  const fillWrites = (statements: readonly string[]): boolean =>
    statements.some((statement) => /^(with|insert|update "event_series")/i.test(statement))

  it.each([
    ['a hide', false, { visibility: 'private', locationVisible: false }, [HIDDEN]],
    ['a loosening', true, { visibility: 'public', locationVisible: true }, []],
  ])(
    '%s during a nightly fill: nothing written that run',
    async (_, hiddenFirst, fields, after) => {
      await importShared(RULE)
      if (hiddenFirst) await hide(HIDDEN)
      clock.now += WEEK
      const count = (await upcoming()).length
      const { id } = await rowOn(HIDDEN)
      // The save runs under the fill's own clock.
      const ran = beforeRequest(fillWrites, () => updateEventFor(OWNER, { id, ...fields }))

      const written = await fill()
      restoreFetch()

      expect(ran()).toBe(true)
      expect(written).toBe(0)
      expect(await upcoming()).toHaveLength(count)
      expect(await fill()).toBeGreaterThan(0)
      expect(await closed()).toEqual(after)
    },
  )
})

describe('N7: opening one of two neighbours', () => {
  it('leaves the other private, and the next change does not hide the series', async () => {
    await cancelledHidden()
    await change(weekly([WE]))

    await show(jan(20))
    expect(await closed()).toEqual([jan(13)])

    await change(weekly([TH]))
    expect(await closed()).toEqual([jan(7), jan(14)])
  })
})

describe('guard 2: a truly new session takes the series’ level', () => {
  it('when a fill reaches a new week', async () => {
    await importShared(RULE)
    await hide(HIDDEN)
    for (let week = 0; week < 3; week += 1) {
      clock.now += WEEK
      await fill()
    }

    expect((await upcoming()).length).toBeGreaterThan(7)
    expect(await closed()).toEqual([])
  })

  it('when the organiser makes the series longer after cancelling the hidden session', async () => {
    // Eight Tuesdays from December 1st end on January 19th; twelve on February 16th.
    const short = { ...RULE, count: 8 }
    await importShared(short)
    await hide(jan(12))
    await sync([exception(short, jan(12), null)])

    await change({ ...short, count: 12 })

    expect((await upcoming()).length).toBeGreaterThan(4)
    expect(await closed()).toEqual([])
  })
})

/** Seeds of each random guard; `SHARING_SEEDS=1-400` plays that range instead. */
const [FIRST_SEED, LAST_SEED] = (process.env.SHARING_SEEDS ?? '1-40').split('-').map(Number)
const SEEDS = Array.from({ length: LAST_SEED! - FIRST_SEED! + 1 }, (_, i) => FIRST_SEED! + i)
const RANDOM_TIMEOUT_MS = 1_800_000
const ZONES = [NEW_YORK, LOS_ANGELES, TOKYO, PARIS] as const

type Random = () => number

function seeded(seed: number): Random {
  let state = Math.imul(seed, 2654435761) >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32
  }
}

const pick = <T>(random: Random, from: readonly T[]): T => from[Math.floor(random() * from.length)]!

function firstRule(random: Random): Rule {
  const rule = { ...RULE, zone: pick(random, ZONES), hour: pick(random, [0, 9, 14, 23]) }
  return pick<Rule>(random, [
    { ...rule, days: [pick(random, [SU, MO, TU, WE, TH, FR, SA])] },
    { ...rule, days: [TU, TH] },
    { ...rule, days: [SU, MO] },
    { ...rule, days: [SA, SU] },
    { ...rule, freq: 'DAILY' },
    { ...rule, freq: 'MONTHLY', monthDay: pick(random, [6, 12, 20]) },
  ])
}

/** The organiser's next rule: a new hour, zone or day. */
function nextRule(random: Random, rule: Rule): Rule {
  const by = pick(random, [-1, 1, 2])
  return pick<Rule>(random, [
    { ...rule, hour: pick(random, [0, 6, 9, 14, 20]) },
    { ...rule, zone: pick(random, ZONES) },
    { ...rule, zone: pick(random, ZONES), hour: pick(random, [0, 9, 19, 20]) },
    { ...rule, days: rule.days.map((day) => (day + by + 7) % 7), monthDay: rule.monthDay + 1 },
    { ...rule, days: [...new Set([...rule.days, pick(random, [SU, MO, WE, FR])])] },
  ])
}

/** The person's own edits that choose no sharing. */
const OWN_EDITS = ['title', 'reminder', 'fixed', 'move', 'rule'] as const

async function editWithoutSharing(random: Random, step: number): Promise<string> {
  const rows = await upcoming()
  if (rows.length === 0) return 'nothing to edit'
  const row = pick(random, rows.slice(0, 8))
  const kind = pick(random, OWN_EDITS)
  if (kind === 'title') await edit(row.id, { title: `Mine ${step}` })
  if (kind === 'reminder') await edit(row.id, { remindMinutesBefore: 10 })
  if (kind === 'fixed') await edit(row.id, { fixed: true })
  if (kind === 'move') {
    // A fixed session takes a new time only with Fixed turned off.
    await edit(row.id, {
      fixed: false,
      startAt: new Date(row.at + HOUR).toISOString(),
      endAt: new Date(row.at + 2 * HOUR).toISOString(),
    })
  }
  // A series with fixed sessions may refuse a new time: either answer is fine here.
  if (kind === 'rule') await saveSeries({ startMinutes: pick(random, [420, 600, 960]) })
  return `${kind} ${new Date(row.at).toISOString()}`
}

interface Sequence {
  readonly broken: readonly string[]
  /** How many sessions were checked, so a run that checks nothing fails. */
  readonly checked: number
}

/**
 * One random run. With `sharing`, the person also hides sessions, and only the
 * sessions a fill adds past the old mark and well after the last hidden one are
 * checked. Without it, every session no organiser exception ever named is.
 */
async function play(seed: number, sharing: boolean): Promise<Sequence> {
  const random = seeded(seed)
  let rule = firstRule(random)
  await importShared(rule, pick(random, [START, Date.parse('2027-01-28T03:00:00Z')]))
  const log = [`${rule.freq} ${rule.days.join()} ${rule.zone} ${rule.hour}h`]
  const broken: string[] = []
  /** Dates the organiser moved or cancelled, and where to. */
  const touched = new Set<string>()
  let checked = 0
  let lastHidden = 0
  /** How far past a hidden session a fill's session is still one of its neighbours. */
  const near = rule.freq === 'MONTHLY' ? 34 * DAY : 9 * DAY

  const openOnly = async (after: string): Promise<void> => {
    if (sharing) return
    for (const row of await upcoming()) {
      const date = dateIn(rule.zone, row.at)
      if (row.linked || [-1, 0, 1].some((by) => touched.has(addDays(date, by)))) continue
      checked += 1
      if (row.level !== 'public' || !row.location || !row.note)
        broken.push(`${after}: ${date} is ${row.level}`)
    }
  }
  const filled = async (after: string): Promise<void> => {
    const mark = (await seriesRow()).generatedThrough!.getTime()
    const had = new Set((await upcoming()).map((row) => row.id))
    await fill()
    if (sharing) {
      for (const row of await upcoming()) {
        if (had.has(row.id) || row.at <= Math.max(mark, lastHidden + near)) continue
        checked += 1
        if (row.level !== 'public' || !row.location)
          broken.push(`${after}: new ${dateIn(rule.zone, row.at)} is ${row.level}`)
      }
    }
    await openOnly(after)
  }

  const steps = 8 + Math.floor(random() * 7)
  for (let step = 0; step < steps; step += 1) {
    const kind = random()
    const rows = await upcoming()
    if (kind < 0.2) {
      if (sharing && rows.length > 0) {
        const row = pick(random, rows.slice(0, 10))
        await edit(row.id, { visibility: 'private', locationVisible: false })
        lastHidden = Math.max(lastHidden, row.at)
        log.push(`hide ${new Date(row.at).toISOString()}`)
      } else if (!sharing) log.push(await editWithoutSharing(random, step))
    } else if (kind < 0.32) {
      const date = addDays(dateIn(rule.zone, clock.now), 1 + Math.floor(random() * 40))
      const original = instant(rule.zone, date, rule.hour)
      if (!onRule(rule, date) || original <= clock.now) continue
      const to = pick(random, [null, original + 3 * HOUR, original + DAY])
      touched.add(date)
      if (to !== null) touched.add(dateIn(rule.zone, to))
      log.push(`organiser ${to === null ? 'cancels' : 'moves'} ${date}`)
      await sync([exception(rule, date, to)])
    } else if (kind < 0.44) {
      rule = { ...rule, title: `Swim ${step}` }
      const full = random() < 0.3
      log.push(`title${full ? ' full' : ''}`)
      await change(rule, full)
    } else if (kind < 0.68) {
      let next = nextRule(random, rule)
      if (next.monthDay > 27) next = { ...next, monthDay: 6 }
      next = { ...next, title: `Swim ${step}` }
      // An exception of the old rule stands on another date in the new zone.
      for (const date of [...touched]) {
        const stood = instant(rule.zone, date, rule.hour)
        touched.add(dateIn(next.zone, stood))
      }
      rule = next
      const full = random() < 0.3
      log.push(`rule ${rule.days.join()} ${rule.zone} ${rule.hour}h${full ? ' full' : ''}`)
      await change(rule, full)
    } else if (kind < 0.82) {
      clock.now += pick(random, [DAY, 2 * DAY, WEEK, 2 * WEEK])
      log.push(`now ${new Date(clock.now).toISOString()}`)
    } else {
      log.push('fill')
      await filled(`step ${step}`)
      continue
    }
    await openOnly(`step ${step}`)
  }
  clock.now += 2 * WEEK
  await filled('last fill')
  clock.now += 6 * WEEK
  await filled('a later fill')
  return {
    broken: broken.length === 0 ? [] : [`seed ${seed}: ${broken[0]} [${log.join(' | ')}]`],
    checked,
  }
}

async function playAll(sharing: boolean): Promise<Sequence> {
  const broken: string[] = []
  let checked = 0
  for (const seed of SEEDS) {
    try {
      const run = await play(seed, sharing)
      broken.push(...run.broken)
      checked += run.checked
    } catch (error) {
      broken.push(`seed ${seed} threw: ${String(error).slice(0, 400)}`)
    }
  }
  return { broken, checked }
}

describe('random runs', () => {
  it(
    'guard 1: no import changes a level when the person never changed sharing',
    async () => {
      const { broken, checked } = await playAll(false)

      expect(broken).toEqual([])
      expect(checked).toBeGreaterThan(0)
    },
    RANDOM_TIMEOUT_MS,
  )

  it(
    'guard 2: a session past the mark takes the series’ level',
    async () => {
      const { broken, checked } = await playAll(true)

      expect(broken).toEqual([])
      expect(checked).toBeGreaterThan(0)
    },
    RANDOM_TIMEOUT_MS,
  )
})
