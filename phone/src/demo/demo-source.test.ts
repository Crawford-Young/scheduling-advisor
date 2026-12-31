import { schemaErrors } from '@/api/testing'
import type { SaveCheckInRequest } from '@/api/contract'
import type { ApiResult, CybondSource } from '@/data/source'
import type { Dose, ItemActual, ItemResult, PlanItem, ScheduleEvent } from '@/pure/types'

import { createDemoSource } from './demo-source'

const ZONE = 'America/Chicago'
/** A Tuesday, noon in Chicago. */
const NOW = new Date('2027-01-05T18:00:00.000Z')
const WEEK = { from: '2027-01-03', to: '2027-01-09' }
const TAP = '2027-01-05T17:59:00.000Z'
const LATER = '2027-01-05T18:00:00.000Z'

const demo = (now: Date = NOW, timeZone: string = ZONE): CybondSource =>
  createDemoSource({ now: () => now, timeZone })

function data<T>(result: ApiResult<T>): T {
  if (!result.ok) throw new Error(`refused: ${result.error.code}`)
  return result.data
}

async function week(source: CybondSource): Promise<readonly ScheduleEvent[]> {
  return data(await source.getSchedule(WEEK)).events
}

async function eventOn(source: CybondSource, title: string, date: string): Promise<ScheduleEvent> {
  const found = (await week(source)).find((e) => e.title === title && e.localDate === date)
  if (!found) throw new Error(`no ${title} on ${date}`)
  return found
}

async function detail(source: CybondSource, title: string, date = '2027-01-05') {
  return data(await source.getEvent((await eventOn(source, title, date)).id))
}

async function completed(source: CybondSource, title: string): Promise<number> {
  const { habits } = data(await source.getHabits())
  return habits.find((habit) => habit.title === title)!.completedThisWeek
}

/** A session check-in that marks every item of the first route. */
async function sessionFor(
  source: CybondSource,
  status: 'done' | 'skipped',
  checkedInAt = TAP,
): Promise<{ id: string; body: SaveCheckInRequest }> {
  const event = await detail(source, 'Strength at home')
  const route = event.plan!.routes[0]!
  return {
    id: event.id,
    body: {
      kind: 'session',
      routeId: route.id,
      results: route.items.map((item) => ({ itemId: item.id, status })),
      checkedInAt,
    },
  }
}

describe.each([
  ['noon', NOW, ZONE],
  ['just after midnight', new Date('2027-01-03T06:00:00.000Z'), ZONE],
  ['late on a Saturday', new Date('2027-01-10T05:59:00.000Z'), ZONE],
  ['across a clock change', new Date('2027-03-14T18:00:00.000Z'), ZONE],
  ['far ahead of UTC', NOW, 'Pacific/Kiritimati'],
])('every answer passes the schema: %s', (_, now, zone) => {
  it('for every read and a check-in', async () => {
    const source = demo(now, zone)
    const habits = data(await source.getHabits())
    const range = { from: habits.weekStart, to: habits.weekEnd }
    const schedule = data(await source.getSchedule(range))
    expect(schemaErrors('Profile', data(await source.getProfile()))).toEqual([])
    expect(schemaErrors('Habits', habits)).toEqual([])
    expect(schemaErrors('Schedule', schedule)).toEqual([])
    expect(schedule.events.length).toBeGreaterThan(10)
    for (const event of schedule.events) {
      const full = data(await source.getEvent(event.id))
      expect(schemaErrors('Event', full)).toEqual([])
      expect(full.hasPlan).toBe(full.plan !== null)
      const saved = await source.saveCheckIn(event.id, {
        kind: 'day',
        answer: 'did',
        checkedInAt: now.toISOString(),
      })
      if (saved.ok) expect(schemaErrors('SaveCheckInResponse', saved.data)).toEqual([])
      else expect(saved.error.code).toBe('session_check_in_exists')
    }
  })
})

describe('the made-up week', () => {
  it('uses the zone of the phone by default, and its clock', async () => {
    const source = createDemoSource()
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone
    expect(data(await source.getProfile()).timeZone).toBe(zone)
    const today = new Date().toLocaleDateString('en-CA', { timeZone: zone })
    const answer = data(await source.getSchedule({ from: today, to: today }))
    expect(answer.events.length).toBeGreaterThan(0)
  })

  it('has habits with and without a plan, and one already done today', async () => {
    const source = demo()
    const stretch = await eventOn(source, 'Morning stretch', '2027-01-05')
    expect(stretch).toMatchObject({ status: 'completed', tracked: true, hasPlan: true })
    expect(stretch.startAt).toBe('2027-01-05T13:00:00.000Z')
    expect(stretch.checkIn?.checkedInAt).toBe('2027-01-05T13:20:00.000Z')
    expect(await eventOn(source, 'Read a chapter', '2027-01-05')).toMatchObject({
      status: 'pending',
      tracked: true,
      hasPlan: false,
    })
  })

  it('has nothing done today before it happened', async () => {
    const early = demo(new Date('2027-01-05T12:00:00.000Z'))
    const stretch = await eventOn(early, 'Morning stretch', '2027-01-05')
    expect(stretch).toMatchObject({ status: 'pending', checkIn: null })
  })

  it('has one-off, fixed, all-day, past-midnight and open-ended events', async () => {
    const events = await week(demo())
    expect(events.some((e) => !e.tracked && e.seriesId === null)).toBe(true)
    expect(events.some((e) => e.fixed)).toBe(true)
    expect(events.find((e) => e.allDay)).toMatchObject({
      startAt: '2027-01-05T06:00:00.000Z',
      endAt: '2027-01-06T05:59:00.000Z',
    })
    expect(events.find((e) => e.title === 'Movie night')).toMatchObject({
      localDate: '2027-01-04',
      startAt: '2027-01-05T04:30:00.000Z',
      endAt: '2027-01-05T06:30:00.000Z',
    })
    expect(events.some((e) => e.endAt === null)).toBe(true)
    expect(events.some((e) => e.color !== null)).toBe(true)
    expect(events.some((e) => e.colorHex !== null)).toBe(true)
  })

  it.each([
    ['America/Chicago', '2027-01-05T18:00:00.000Z', '2027-01-06T05:59:00.000Z'],
    // The clocks skip from 23:00 to midnight: the last minute there is, 22:59.
    ['America/Nuuk', '2027-03-27T15:00:00.000Z', '2027-03-28T00:59:00.000Z'],
  ])('ends an all-day event at the last minute of its day in %s', async (zone, now, end) => {
    const source = demo(new Date(now), zone)
    const { weekStart, weekEnd } = data(await source.getHabits())
    const { events } = data(await source.getSchedule({ from: weekStart, to: weekEnd }))
    expect(events.find((e) => e.allDay)?.endAt).toBe(end)
  })

  it('lists events in start order, for the asked days only', async () => {
    const source = demo()
    const events = data(await source.getSchedule({ from: '2027-01-05', to: '2027-01-06' })).events
    expect(new Set(events.map((e) => e.localDate))).toEqual(new Set(['2027-01-05', '2027-01-06']))
    const starts = events.map((e) => e.startAt)
    expect(starts).toEqual([...starts].sort())
  })

  it('reads dates in the asked zone', async () => {
    const answer = data(await demo().getSchedule({ ...WEEK, timeZone: 'Asia/Tokyo' }))
    expect(answer.timeZone).toBe('Asia/Tokyo')
    expect(answer.events.find((e) => e.title === 'Movie night')?.localDate).toBe('2027-01-05')
    const habits = data(await demo().getHabits({ timeZone: 'Asia/Tokyo' }))
    expect(habits).toMatchObject({ timeZone: 'Asia/Tokyo', weekStart: '2027-01-03' })
  })

  it('has a plan with every kind of dose, per side, two routes and diagrams', async () => {
    const plan = (await detail(demo(), 'Strength at home')).plan!
    expect(plan.routes).toHaveLength(2)
    const items: readonly PlanItem[] = plan.routes[0]!.items
    const doses: readonly Dose[] = items.map((item) => item.dose)
    expect(new Set(doses.map((dose) => dose.kind))).toEqual(
      new Set(['sets', 'hold', 'duration', 'intervals', 'circuit']),
    )
    expect(doses.some((dose) => dose.perSide)).toBe(true)
    expect(items.some((item) => item.diagram)).toBe(true)
  })

  it('counts the habits of the current week', async () => {
    const source = demo()
    const habits = data(await source.getHabits())
    expect(habits).toMatchObject({ weekStart: '2027-01-03', weekEnd: '2027-01-09' })
    expect(habits.habits.map((h) => h.title)).toEqual([
      'Morning stretch',
      'Read a chapter',
      'Strength at home',
    ])
    expect(habits.habits.map((h) => h.weeklyTarget)).toEqual([5, null, 3])
    expect(habits.habits[0]).toMatchObject({
      completedThisWeek: 3,
      nextStartAt: '2027-01-06T13:00:00.000Z',
    })
    const events = await week(source)
    expect(events.filter((e) => e.seriesId === habits.habits[0]!.id)).toHaveLength(7)
  })

  it('names the next start whether or not it is already done', async () => {
    const source = demo()
    const next = await eventOn(source, 'Morning stretch', '2027-01-06')
    await source.saveCheckIn(next.id, { kind: 'day', answer: 'did', checkedInAt: TAP })
    expect(data(await source.getHabits()).habits[0]!.nextStartAt).toBe(next.startAt)
  })

  it('has no next start once the made-up days have passed', async () => {
    let now = NOW
    const source = createDemoSource({ now: () => now, timeZone: ZONE })
    now = new Date('2027-03-01T18:00:00.000Z')
    expect(data(await source.getHabits()).habits[0]).toMatchObject({
      completedThisWeek: 0,
      nextStartAt: null,
    })
  })
})

describe('check-ins', () => {
  it('completes the event and adds to the habit', async () => {
    const source = demo()
    const before = await completed(source, 'Strength at home')
    const { id, body } = await sessionFor(source, 'done')
    const saved = data(await source.saveCheckIn(id, body))
    expect(saved).toMatchObject({ outcome: 'saved', checkIn: { kind: 'session', answer: 'did' } })
    expect(data(await source.getEvent(id))).toMatchObject({
      status: 'completed',
      checkIn: saved.checkIn,
    })
    expect(await completed(source, 'Strength at home')).toBe(before + 1)
  })

  it('leaves the event pending when everything was skipped', async () => {
    const source = demo()
    const { id, body } = await sessionFor(source, 'skipped')
    const saved = data(await source.saveCheckIn(id, body))
    expect(saved.checkIn.answer).toBe('didnt')
    expect(data(await source.getEvent(id)).status).toBe('pending')
  })

  it('takes a yes or no with its note, and takes it back', async () => {
    const source = demo()
    const { id } = await eventOn(source, 'Read a chapter', '2027-01-05')
    const yes = data(
      await source.saveCheckIn(id, {
        kind: 'day',
        answer: 'did',
        note: '  Two chapters  ',
        checkedInAt: TAP,
      }),
    )
    expect(yes.checkIn).toEqual({
      kind: 'day',
      answer: 'did',
      note: 'Two chapters',
      checkedInAt: TAP,
    })
    const no = data(
      await source.saveCheckIn(id, {
        kind: 'day',
        answer: 'didnt',
        note: ' ',
        checkedInAt: LATER,
      }),
    )
    expect(no.checkIn).toMatchObject({ answer: 'didnt', note: null })
    expect(data(await source.getEvent(id)).status).toBe('pending')
  })

  it('answers unchanged for a resend and kept_newer for an older tap', async () => {
    const source = demo()
    const { id, body } = await sessionFor(source, 'done', LATER)
    await source.saveCheckIn(id, body)
    expect(data(await source.saveCheckIn(id, body)).outcome).toBe('unchanged')
    const older = await sessionFor(source, 'skipped', TAP)
    const kept = data(await source.saveCheckIn(id, older.body))
    expect(kept).toMatchObject({ outcome: 'kept_newer', checkIn: { answer: 'did' } })
  })

  it('refuses what the server refuses', async () => {
    const source = demo()
    const { id, body } = await sessionFor(source, 'done')
    const session = body as Extract<SaveCheckInRequest, { kind: 'session' }>
    const mismatch = { kind: 'refused', status: 409, code: 'plan_mismatch' }
    const bad: readonly SaveCheckInRequest[] = [
      { ...session, routeId: 'no-such-route' },
      { ...session, results: [{ itemId: 'no-such-item', status: 'done' }] },
      {
        ...session,
        results: [{ itemId: 'warm-up', status: 'done', actual: { kind: 'intervals', rounds: 1 } }],
      },
    ]
    for (const request of bad) {
      expect(await source.saveCheckIn(id, request)).toEqual({ ok: false, error: mismatch })
    }
    const read = await eventOn(source, 'Read a chapter', '2027-01-05')
    expect(await source.saveCheckIn(read.id, session)).toEqual({ ok: false, error: mismatch })

    await source.saveCheckIn(id, session)
    expect(
      await source.saveCheckIn(id, { kind: 'day', answer: 'did', checkedInAt: LATER }),
    ).toEqual({
      ok: false,
      error: { kind: 'refused', status: 409, code: 'session_check_in_exists' },
    })
  })

  it('accepts an actual of the right kind', async () => {
    const source = demo()
    const { id, body } = await sessionFor(source, 'done')
    const saved = await source.saveCheckIn(id, {
      ...(body as Extract<SaveCheckInRequest, { kind: 'session' }>),
      results: [{ itemId: 'warm-up', status: 'done', actual: { kind: 'duration', minutes: 4 } }],
    })
    expect(saved.ok).toBe(true)
  })
})

describe('what a session records', () => {
  const mismatch = { ok: false, error: { kind: 'refused', status: 409, code: 'plan_mismatch' } }

  async function record(itemId: string, actual: ItemActual, routeId = 'full') {
    const source = demo()
    const { id } = await eventOn(source, 'Strength at home', '2027-01-05')
    return source.saveCheckIn(id, {
      kind: 'session',
      routeId,
      results: [{ itemId, status: 'done', actual }],
      checkedInAt: TAP,
    })
  }

  const circuit = (parts: Extract<ItemActual, { kind: 'circuit' }>['parts']): ItemActual => ({
    kind: 'circuit',
    rounds: 2,
    parts,
  })

  it.each<[string, string, ItemActual, string]>([
    ['a value per set', 'squat', { kind: 'sets', reps: [8, 9, 10] }, 'full'],
    [
      'a value per hold and side',
      'side-plank',
      { kind: 'hold', holdSec: [20, 20, 20, 20, 9, 0] },
      'full',
    ],
    ['a value per set and side', 'lunge', { kind: 'sets', reps: [8, 8, 8, 8] }, 'short'],
    ['a value per hold', 'bridge', { kind: 'hold', holdSec: [30, 30, 30] }, 'short'],
    ['rounds', 'intervals', { kind: 'intervals', rounds: 4 }, 'full'],
    ['a circuit with no parts', 'circuit', { kind: 'circuit', rounds: 1 }, 'full'],
    [
      'a circuit with its parts',
      'circuit',
      circuit([
        { partId: 'push-up', actual: { kind: 'sets', reps: [8] } },
        { partId: 'plank', actual: { kind: 'hold', holdSec: [30] } },
      ]),
      'full',
    ],
  ])('takes %s', async (_, itemId, actual, routeId) => {
    expect((await record(itemId, actual, routeId)).ok).toBe(true)
  })

  it.each<[string, string, ItemActual]>([
    ['1 value for 3 sets', 'squat', { kind: 'sets', reps: [8] }],
    ['3 values where each side needs 3', 'side-plank', { kind: 'hold', holdSec: [20, 20, 20] }],
    [
      'an unknown part',
      'circuit',
      circuit([{ partId: 'no-such-part', actual: { kind: 'sets', reps: [8] } }]),
    ],
    [
      'a part measured as something else',
      'circuit',
      circuit([{ partId: 'plank', actual: { kind: 'sets', reps: [8] } }]),
    ],
    [
      'a part with too many values',
      'circuit',
      circuit([{ partId: 'push-up', actual: { kind: 'sets', reps: [8, 8] } }]),
    ],
  ])('refuses %s', async (_, itemId, actual) => {
    expect(await record(itemId, actual)).toEqual(mismatch)
  })
})

describe('a request the server would not read', () => {
  const invalid = { ok: false, error: { kind: 'refused', status: 400, code: 'invalid_request' } }
  const LONGEST_NOTE = 'a'.repeat(500)
  const done = { itemId: 'warm-up', status: 'done' } as const
  const circuitTwice = {
    itemId: 'circuit',
    status: 'done',
    actual: {
      kind: 'circuit',
      rounds: 1,
      parts: [
        { partId: 'plank', actual: { kind: 'hold', holdSec: [30] } },
        { partId: 'plank', actual: { kind: 'hold', holdSec: [30] } },
      ],
    },
  } as const
  const session = (results: readonly ItemResult[]): SaveCheckInRequest => ({
    kind: 'session',
    routeId: 'full',
    results,
    checkedInAt: TAP,
  })
  const day = (note: string): SaveCheckInRequest => ({
    kind: 'day',
    answer: 'did',
    note,
    checkedInAt: TAP,
  })

  async function save(body: SaveCheckInRequest) {
    const source = demo()
    const { id } = await eventOn(source, 'Strength at home', '2027-01-05')
    return source.saveCheckIn(id, body)
  }

  it.each([
    ['a tap time it cannot read', { ...day('Fine'), checkedInAt: 'yesterday' }],
    ['no results', session([])],
    [
      'more results than the limit',
      session(Array.from({ length: 51 }, (_, i) => ({ ...done, itemId: `item-${i}` }))),
    ],
    ['an item twice', session([done, done])],
    ['a circuit part twice', session([circuitTwice])],
    ['an empty item note', session([{ ...done, note: '' }])],
    ['an over-long item note', session([{ ...done, note: `${LONGEST_NOTE}a` }])],
    ['an over-long day note', day(`${LONGEST_NOTE}a`)],
  ])('refuses %s', async (_, body) => {
    expect(await save(body)).toEqual(invalid)
  })

  it('takes notes of the longest length, the day note after trimming', async () => {
    expect((await save(day(`  ${LONGEST_NOTE}  `))).ok).toBe(true)
    expect((await save(session([{ ...done, note: LONGEST_NOTE }]))).ok).toBe(true)
  })
})

describe('the moment of the tap', () => {
  const day = (checkedInAt: string): SaveCheckInRequest => ({
    kind: 'day',
    answer: 'did',
    checkedInAt,
  })

  it('counts a tap a little ahead of the clock as now', async () => {
    const source = demo()
    const { id } = await eventOn(source, 'Read a chapter', '2027-01-05')
    const saved = data(await source.saveCheckIn(id, day('2027-01-05T18:05:00.000Z')))
    expect(saved.checkIn.checkedInAt).toBe(NOW.toISOString())
  })

  it('refuses one further ahead, before looking for the event', async () => {
    const ahead = { ok: false, error: { kind: 'refused', status: 400, code: 'clock_ahead' } }
    expect(await demo().saveCheckIn('nothing', day('2027-01-05T18:05:00.001Z'))).toEqual(ahead)
  })

  it('knows a resend whatever order its keys come in', async () => {
    const source = demo()
    const { id } = await eventOn(source, 'Strength at home', '2027-01-05')
    const first: SaveCheckInRequest = {
      kind: 'session',
      routeId: 'full',
      results: [{ itemId: 'squat', status: 'done', actual: { kind: 'sets', reps: [8, 8, 8] } }],
      checkedInAt: TAP,
    }
    const again: SaveCheckInRequest = {
      checkedInAt: TAP,
      results: [{ actual: { reps: [8, 8, 8], kind: 'sets' }, status: 'done', itemId: 'squat' }],
      routeId: 'full',
      kind: 'session',
    }
    await source.saveCheckIn(id, first)
    expect(data(await source.saveCheckIn(id, again)).outcome).toBe('unchanged')
  })
})

describe('refused reads', () => {
  const notFound = { ok: false, error: { kind: 'refused', status: 404, code: 'not_found' } }
  const invalid = { ok: false, error: { kind: 'refused', status: 400, code: 'invalid_request' } }

  it('knows no other event', async () => {
    expect(await demo().getEvent('nothing')).toEqual(notFound)
    expect(
      await demo().saveCheckIn('nothing', { kind: 'day', answer: 'did', checkedInAt: TAP }),
    ).toEqual(notFound)
  })

  it.each([
    { from: '2027-01-05', to: '2027-01-04' },
    { from: '2027-01-03', to: '2027-01-10' },
    { ...WEEK, timeZone: 'Nowhere/Town' },
    { from: '2027-1-3', to: '2027-01-09' },
    { from: '2027-01-03', to: '2027-01-09T00:00:00.000Z' },
    { from: '2027-02-29', to: '2027-03-02' },
    { from: '1999-12-31', to: '2000-01-02' },
    { from: '2100-12-31', to: '2101-01-02' },
  ])('refuses %p', async (query) => {
    expect(await demo().getSchedule(query)).toEqual(invalid)
  })

  it('refuses an unknown zone for habits', async () => {
    expect(await demo().getHabits({ timeZone: 'Nowhere/Town' })).toEqual(invalid)
  })
})

describe('reminders', () => {
  it('has them off on the web, so the phone has a row for its own', async () => {
    expect(data(await demo().getProfile()).remindersEnabled).toBe(false)
  })

  it('has events with one at the start, some time before it, and none', async () => {
    const { events } = data(await demo().getSchedule({ from: '2027-01-03', to: '2027-01-09' }))
    const leadOf = (title: string): number | null | undefined =>
      events.find((event) => event.title === title)!.remindMinutesBefore

    expect(leadOf('Morning stretch')).toBe(0)
    expect(leadOf('Strength at home')).toBe(10)
    expect(leadOf('Dentist')).toBe(60)
    expect(leadOf('Read a chapter')).toBeNull()
    // Missing says nothing, null says none: a made-up event always says which.
    expect(events.filter((event) => event.remindMinutesBefore === undefined)).toEqual([])
  })
})
