import { useQueryClient, type QueryClient } from '@tanstack/react-query'
import { act, renderHook } from '@testing-library/react-native'
import type { ReactElement, ReactNode } from 'react'

import { createDemoSource } from '@/demo/demo-source'
import { changesOf, deleteQuery, draftOf, editRequest } from '@/pure/event-draft'
import type { EventChanges, EventDetail, ScheduleEvent } from '@/pure/types'
import { createMemoryStore, type KeyValueStore } from '@/storage/key-value'
import { createWeekCache } from '@/storage/week-cache'

import { DataProvider } from './DataProvider'
import { newEventId, useEventWrites, type EventWrites } from './event-writes'
import { eventKey } from './queries'
import type { ApiFailure, ApiResult, CybondSource } from './source'
import type { CalendarRange } from './calendar-range'
import { appGoes } from './testing-stays'
import { useCalendarRange } from './useCalendarRange'
import { useEvent, type EventState } from './useEvent'
import { useHabits, type HabitsState } from './useHabits'

let mockIds = 0
// The phone's own random numbers are not there in a test.
jest.mock('expo-crypto', () => ({ randomUUID: () => `id-${String((mockIds += 1))}` }))

const THIS_WEEK = '2027-01-05'
const NEXT_WEEK = '2027-01-12'
const LATER_WEEK = '2027-02-02'
const NEVER = new Promise<never>(() => undefined)
const NEW = {
  id: '00000000-0000-4000-8000-0000000000aa',
  title: 'Water the plants',
  startAt: '2027-01-05T19:00:00.000Z',
  endAt: '2027-01-05T19:45:00.000Z',
}

interface Seen {
  readonly client: QueryClient
  readonly writes: EventWrites
  readonly now: CalendarRange
  readonly next: CalendarRange
  readonly event: EventState
  readonly habits: HabitsState
}

interface Opened {
  readonly current: Seen
  readonly unmount: () => Promise<void>
}

/** The demo as the server, each answer of which a test can replace. */
let source: CybondSource
let store: KeyValueStore

const pass = (ms = 1_500): Promise<void> => act(() => jest.advanceTimersByTimeAsync(ms))

async function open(eventId = NEW.id): Promise<Opened> {
  const wrapper = ({ children }: { readonly children: ReactNode }): ReactElement => (
    <DataProvider mode="demo" makeSource={() => source} store={store}>
      {children}
    </DataProvider>
  )
  const { result, unmount } = await renderHook(
    () => ({
      client: useQueryClient(),
      writes: useEventWrites(),
      now: useCalendarRange([THIS_WEEK]).range,
      next: useCalendarRange([NEXT_WEEK]).range,
      event: useEvent(eventId),
      habits: useHabits(),
    }),
    { wrapper },
  )
  await pass()
  return {
    get current() {
      return result.current
    },
    unmount,
  }
}

/** The answer of a write, with what it shows drawn but nothing loaded again. */
async function write<T>(call: () => Promise<T>): Promise<T> {
  let answer: T | undefined
  await act(async () => {
    answer = await call()
    await jest.advanceTimersByTimeAsync(0)
  })
  return answer!
}

const named = (range: CalendarRange, title: string): readonly ScheduleEvent[] =>
  range.events.filter((event) => event.title === title)

const hasHabit = ({ habits }: Seen, title: string): boolean =>
  habits.habits!.habits.some((habit) => habit.title === title)

/** From the server, not from the screens. */
async function stored(title: string, day = THIS_WEEK): Promise<EventDetail> {
  const from = day === THIS_WEEK ? '2027-01-05' : '2027-01-10'
  const answer = await source.getSchedule({
    from,
    to: day === THIS_WEEK ? '2027-01-09' : '2027-01-16',
  })
  if (!answer.ok) throw new Error('No week')
  const event = await source.getEvent(answer.data.events.find((one) => one.title === title)!.id)
  if (!event.ok) throw new Error('No event')
  return event.data
}

/** The demo's own create, for a server that writes and whose answer is lost. */
let createDemoWrite: CybondSource['createEvent']

/** From now on nothing that is asked for comes, so only what the write shows is there. */
function stopLoads(): void {
  jest.spyOn(source, 'getSchedule').mockReturnValue(NEVER)
  jest.spyOn(source, 'getEvent').mockReturnValue(NEVER)
  jest.spyOn(source, 'getHabits').mockReturnValue(NEVER)
}

const fails = (error: ApiFailure): ApiResult<never> => ({ ok: false, error })
const refused = (code: ApiFailure['code'], event?: EventDetail): ApiResult<never> =>
  fails({ kind: 'refused', status: 409, ...(code && { code }), ...(event && { event }) })

const change = (event: EventDetail, changes: EventChanges, scope: 'event' | 'series' = 'event') =>
  editRequest(event, changes, { scope })

beforeEach(() => {
  jest.useFakeTimers()
  // A Tuesday, noon where the tests run.
  jest.setSystemTime(new Date(2027, 0, 5, 12, 0))
  source = createDemoSource()
  createDemoWrite = source.createEvent
  store = createMemoryStore()
})

afterEach(() => {
  jest.restoreAllMocks()
  jest.useRealTimers()
})

describe('create', () => {
  it('shows the event at once, on its own too, and in the copy on the phone', async () => {
    const seen = await open()
    expect(seen.current.event).toMatchObject({ status: 'error', reason: 'gone' })
    const sent = jest.spyOn(source, 'createEvent')
    stopLoads()

    const answer = await write(() => seen.current.writes.create(NEW))

    expect(sent).toHaveBeenCalledWith(NEW)
    expect(answer).toMatchObject({ outcome: 'saved', event: NEW })
    expect(named(seen.current.now, NEW.title)).toHaveLength(1)
    expect(named(seen.current.next, NEW.title)).toEqual([])
    expect(seen.current.event).toMatchObject({ status: 'ready', event: NEW })
    const starts = seen.current.now.events.map(({ startAt }) => startAt)
    expect(starts).toEqual([...starts].sort())
    const kept = await createWeekCache(store, 'demo').read()
    expect(kept.week?.data.events.some(({ id }) => id === NEW.id)).toBe(true)
  })

  it('leaves a day that is not loaded for later', async () => {
    const seen = await open()
    const far = { startAt: `${LATER_WEEK}T19:00:00.000Z`, endAt: `${LATER_WEEK}T20:00:00.000Z` }
    await write(() => seen.current.writes.create({ ...NEW, ...far }))
    await pass()
    expect(named(seen.current.now, NEW.title)).toEqual([])
    expect(named(seen.current.next, NEW.title)).toEqual([])
  })

  it('has a week that is still loading for the first time ask again', async () => {
    const { getSchedule } = source
    const old = [
      await getSchedule({ from: '2027-01-03', to: '2027-01-09' }),
      await getSchedule({ from: '2026-12-27', to: '2027-01-02' }),
    ]
    let release = (): void => undefined
    const slow = new Promise<void>((resolve) => {
      release = resolve
    })
    const spy = jest.spyOn(source, 'getSchedule')
    spy.mockImplementation(({ from }) =>
      slow.then(() => (from === '2027-01-03' ? old[0]! : old[1]!)),
    )
    const seen = await open()
    expect(seen.current.now.status).toBe('loading')
    spy.mockImplementation(getSchedule)

    await write(() => seen.current.writes.create(NEW))
    await pass()
    release()
    await pass()

    expect(named(seen.current.now, NEW.title)).toHaveLength(1)
  })

  it('leaves what is not about events alone', async () => {
    const seen = await open()
    const profile = jest.spyOn(source, 'getProfile')
    const { client } = seen.current
    const ofTheAccount = eventKey('live', NEW.id)
    await act(() => client.setQueryData(ofTheAccount, 'theirs'))
    await write(() => seen.current.writes.create(NEW))
    await pass()
    expect(client.getQueryState(ofTheAccount)).toMatchObject({
      data: 'theirs',
      isInvalidated: false,
    })
    expect(profile).not.toHaveBeenCalled()
  })

  it('counts an event the server has already as saved', async () => {
    const seen = await open()
    await source.createEvent(NEW)
    const answer = await write(() => seen.current.writes.create({ ...NEW, title: 'Typed on' }))
    expect(answer).toMatchObject({ outcome: 'saved', event: { title: NEW.title } })
    expect(named(seen.current.now, NEW.title)).toHaveLength(1)
  })

  it.each<[string, ApiResult<never>, object]>([
    ['not_saved', refused('not_saved'), { outcome: 'refused', code: 'not_saved' }],
    ['a taken id', refused('already_exists'), { outcome: 'refused', code: 'already_exists' }],
    ['an unknown code', refused(undefined), { outcome: 'refused', code: undefined }],
    ['no network', fails({ kind: 'offline' }), { outcome: 'unknown', kind: 'offline' }],
    ['a broken server', fails({ kind: 'server' }), { outcome: 'unknown', kind: 'server' }],
    ['the limit', fails({ kind: 'rate_limited' }), { outcome: 'unknown', kind: 'rate_limited' }],
  ])('says what came of it, and shows nothing, after %s', async (_, answer, result) => {
    const seen = await open()
    jest.spyOn(source, 'createEvent').mockResolvedValue(answer)
    expect(await write(() => seen.current.writes.create(NEW))).toEqual(result)
    await pass()
    expect(named(seen.current.now, NEW.title)).toEqual([])
  })
})

describe('edit', () => {
  it('shows an event moved to another loaded week there at once, and only there', async () => {
    const run = await stored('Grocery run')
    const seen = await open(run.id)
    stopLoads()
    const time = { startAt: `${NEXT_WEEK}T18:00:00.000Z`, endAt: `${NEXT_WEEK}T18:45:00.000Z` }

    const answer = await write(() => seen.current.writes.edit(run.id, change(run, time)))

    expect(answer).toMatchObject({ outcome: 'saved', event: time })
    expect(named(seen.current.now, run.title)).toEqual([])
    expect(named(seen.current.next, run.title)).toMatchObject([{ ...time, localDate: NEXT_WEEK }])
    expect(seen.current.event).toMatchObject({ status: 'ready', event: time })
    const kept = await createWeekCache(store, 'demo').read()
    expect(kept.week?.data.events.some(({ id }) => id === run.id)).toBe(false)
  })

  it('shows an event on both sides of the week it reaches into', async () => {
    const run = await stored('Grocery run')
    const seen = await open(run.id)
    stopLoads()
    // A Saturday night: also the day before the next week.
    const startAt = new Date(2027, 0, 9, 22, 0).toISOString()
    const endAt = new Date(2027, 0, 10, 2, 0).toISOString()
    await write(() => seen.current.writes.edit(run.id, change(run, { startAt, endAt })))
    expect(named(seen.current.now, run.title)).toHaveLength(1)
    expect(named(seen.current.next, run.title)).toHaveLength(1)
  })

  it('loads the weeks it touches again, and not the habits for a single event', async () => {
    const run = await stored('Grocery run')
    const seen = await open(run.id)
    const week = jest.spyOn(source, 'getSchedule')
    const [habits, event] = [jest.spyOn(source, 'getHabits'), jest.spyOn(source, 'getEvent')]
    await write(() => seen.current.writes.edit(run.id, change(run, { title: 'Market' })))
    await pass()
    // This week and the days before it, but not the next one.
    expect(week).toHaveBeenCalledTimes(2)
    expect(event).toHaveBeenCalledTimes(1)
    expect(habits).not.toHaveBeenCalled()
    expect(named(seen.current.now, 'Market')).toHaveLength(1)
  })

  it('loads the habits again for a session', async () => {
    const session = await stored('Read a chapter')
    const seen = await open(session.id)
    const habits = jest.spyOn(source, 'getHabits')
    const time = { startAt: '2027-01-05T18:30:00.000Z', endAt: '2027-01-05T18:45:00.000Z' }
    await write(() => seen.current.writes.edit(session.id, change(session, time)))
    await pass()
    expect(habits).toHaveBeenCalledTimes(1)
  })

  it('does not let a load from before the answer bring the old event back', async () => {
    const run = await stored('Grocery run')
    const seen = await open(run.id)
    const { getSchedule } = source
    // An answer from before the write that comes after it.
    const old = [
      await getSchedule({ from: '2027-01-03', to: '2027-01-09' }),
      await getSchedule({ from: '2026-12-27', to: '2027-01-02' }),
    ]
    let release = (): void => undefined
    const slow = new Promise<void>((resolve) => {
      release = resolve
    })
    const spy = jest.spyOn(source, 'getSchedule')
    for (const answer of old) spy.mockImplementationOnce(() => slow.then(() => answer))
    await act(() => seen.current.now.refresh())
    await pass(0)
    expect(spy).toHaveBeenCalledTimes(2)

    await write(() => seen.current.writes.edit(run.id, change(run, { title: 'Market' })))
    release()
    await pass()

    expect(named(seen.current.now, 'Market')).toHaveLength(1)
    expect(named(seen.current.now, run.title)).toEqual([])
  })

  it('keeps showing the new state when the reload fails', async () => {
    const run = await stored('Grocery run')
    const seen = await open(run.id)
    jest.spyOn(source, 'getSchedule').mockResolvedValue(fails({ kind: 'offline' }))
    await write(() => seen.current.writes.edit(run.id, change(run, { title: 'Market' })))
    await pass(5_000)
    expect(named(seen.current.now, 'Market')).toHaveLength(1)
  })

  it('shows this event of a series at once, and the rest once every week is loaded', async () => {
    const session = await stored('Read a chapter')
    const seen = await open(session.id)
    const { getSchedule, getHabits } = source
    let release = (): void => undefined
    const slow = new Promise<void>((resolve) => {
      release = resolve
    })
    jest.spyOn(source, 'getSchedule').mockImplementation((q) => slow.then(() => getSchedule(q)))
    jest.spyOn(source, 'getHabits').mockImplementation((q) => slow.then(() => getHabits(q)))
    const request = change(session, { title: 'Read' }, 'series')

    await write(() => seen.current.writes.edit(session.id, request))
    expect(named(seen.current.now, 'Read')).toHaveLength(1)
    release()
    await pass()

    expect(named(seen.current.now, 'Read')).toHaveLength(5)
    expect(named(seen.current.next, 'Read').length).toBeGreaterThan(0)
    expect(named(seen.current.next, 'Read a chapter')).toEqual([])
    expect(hasHabit(seen.current, 'Read')).toBe(true)
  })

  it('shows what was changed elsewhere, and answers with it', async () => {
    const run = await stored('Grocery run')
    const seen = await open(run.id)
    await source.editEvent(run.id, change(run, { endAt: '2027-01-05T23:30:00.000Z' }))
    stopLoads()
    const draft = { ...draftOf(run), title: 'Market' }

    const answer = await write(() =>
      seen.current.writes.edit(run.id, change(run, changesOf(run, draft)!)),
    )

    const event = { ...run, endAt: '2027-01-05T23:30:00.000Z' }
    expect(answer).toEqual({ outcome: 'changed_elsewhere', event })
    expect(named(seen.current.now, run.title)[0]?.endAt).toBe(event.endAt)
    expect(seen.current.event).toEqual({ status: 'ready', event })
  })

  it('takes away an event the server does not have any more', async () => {
    const run = await stored('Grocery run')
    const seen = await open(run.id)
    await source.deleteEvent(run.id, { scope: 'event' })
    stopLoads()
    const answer = await write(() =>
      seen.current.writes.edit(run.id, change(run, { title: 'Market' })),
    )
    expect(answer).toEqual({ outcome: 'refused', code: 'not_found' })
    expect(named(seen.current.now, run.title)).toEqual([])
  })

  it('loads again what a refusal is about', async () => {
    const run = await stored('Grocery run')
    const seen = await open(run.id)
    await source.editEvent(run.id, change(run, { fixed: true }))
    const answer = await write(() =>
      seen.current.writes.edit(run.id, change(run, { title: 'Market' })),
    )
    await pass()
    expect(answer).toEqual({ outcome: 'refused', code: 'event_fixed' })
    expect(named(seen.current.now, run.title)[0]?.fixed).toBe(true)
  })

  it('leaves an event that lost its time in no week', async () => {
    const run = await stored('Grocery run')
    const seen = await open(run.id)
    stopLoads()
    const event = { ...run, startAt: null, endAt: null }
    jest.spyOn(source, 'editEvent').mockResolvedValue(refused('event_changed', event))
    await write(() => seen.current.writes.edit(run.id, change(run, { title: 'Market' })))
    expect(named(seen.current.now, run.title)).toEqual([])
  })

  it('touches nothing when the person turns out to be signed out', async () => {
    const run = await stored('Grocery run')
    const seen = await open(run.id)
    const loads = [jest.spyOn(source, 'getSchedule'), jest.spyOn(source, 'getEvent')]
    jest.spyOn(source, 'editEvent').mockResolvedValue(fails({ kind: 'unauthorized' }))
    const before = seen.current.now.events
    expect(
      await write(() => seen.current.writes.edit(run.id, change(run, { title: 'Market' }))),
    ).toEqual({ outcome: 'unknown', kind: 'unauthorized' })
    await pass()
    expect(seen.current.now.events).toBe(before)
    for (const load of loads) expect(load).not.toHaveBeenCalled()
  })
})

it('touches nothing on the phone when the answer comes after the sign-out', async () => {
  const seen = await open()
  const { writes } = seen.current
  const { createEvent } = source
  let release = (): void => undefined
  const slow = new Promise<void>((resolve) => {
    release = resolve
  })
  jest.spyOn(source, 'createEvent').mockImplementation((r) => slow.then(() => createEvent(r)))
  const answer = writes.create(NEW)
  await seen.unmount()
  const before = JSON.stringify(await createWeekCache(store, 'demo').read())
  const loads = jest.spyOn(source, 'getSchedule')
  release()
  await pass()
  expect(await answer).toMatchObject({ outcome: 'saved' })
  expect(JSON.stringify(await createWeekCache(store, 'demo').read())).toBe(before)
  expect(loads).not.toHaveBeenCalled()
})

describe('remove', () => {
  it('takes the event out of every week and the copy on the phone', async () => {
    const run = await stored('Grocery run')
    const seen = await open(run.id)
    jest.spyOn(source, 'getSchedule').mockReturnValue(NEVER)

    const answer = await write(() =>
      seen.current.writes.remove(run.id, deleteQuery(run, { scope: 'event' })),
    )

    expect(answer).toEqual({ outcome: 'deleted' })
    expect(named(seen.current.now, run.title)).toEqual([])
    const kept = await createWeekCache(store, 'demo').read()
    expect(kept.week?.data.events.some(({ id }) => id === run.id)).toBe(false)
    expect(kept.week?.data.events.length).toBeGreaterThan(0)
    await pass()
    expect(seen.current.event).toMatchObject({ status: 'error', reason: 'gone' })
  })

  it('takes it out of a week that only the calendar loaded, and forgets the event', async () => {
    const session = await stored('Read a chapter', NEXT_WEEK)
    const seen = await open()
    await act(() => seen.current.client.setQueryData(eventKey('demo', session.id), session))
    const count = named(seen.current.next, session.title).length
    stopLoads()
    await write(() =>
      seen.current.writes.remove(session.id, deleteQuery(session, { scope: 'event' })),
    )
    expect(named(seen.current.next, session.title)).toHaveLength(count - 1)
    expect(seen.current.client.getQueryData(eventKey('demo', session.id))).toBeUndefined()
  })

  it('reads as gone on an open screen when no reload works, also later', async () => {
    const run = await stored('Grocery run')
    const seen = await open(run.id)
    const offline = fails({ kind: 'offline' })
    jest.spyOn(source, 'getSchedule').mockResolvedValue(offline)
    const event = jest.spyOn(source, 'getEvent').mockResolvedValue(offline)

    await write(() => seen.current.writes.remove(run.id, deleteQuery(run, { scope: 'event' })))
    await pass(5_000)

    expect(seen.current.event).toMatchObject({ status: 'error', reason: 'gone' })
    await appGoes('background')
    await pass(120_000)
    await appGoes('active')
    await pass(5_000)
    expect(seen.current.event).toMatchObject({ status: 'error', reason: 'gone' })
    expect(event).not.toHaveBeenCalled()
  })

  it('makes no copy of an event that had none', async () => {
    const run = await stored('Grocery run')
    const seen = await open()
    await write(() => seen.current.writes.remove(run.id, deleteQuery(run, { scope: 'event' })))
    expect(named(seen.current.now, run.title)).toEqual([])
    expect(seen.current.client.getQueryState(eventKey('demo', run.id))).toBeUndefined()
  })

  it('counts an event that is gone already as deleted', async () => {
    const run = await stored('Grocery run')
    const seen = await open(run.id)
    await source.deleteEvent(run.id, { scope: 'event' })
    expect(await write(() => seen.current.writes.remove(run.id, { scope: 'event' }))).toEqual({
      outcome: 'deleted',
    })
    expect(named(seen.current.now, run.title)).toEqual([])
  })

  it('takes this event of a series at once, and the rest with the reload', async () => {
    const session = await stored('Read a chapter', NEXT_WEEK)
    const seen = await open(session.id)
    const count = named(seen.current.next, session.title).length
    const query = deleteQuery(session, { scope: 'series' })
    await write(() => {
      jest.spyOn(source, 'getSchedule').mockReturnValueOnce(NEVER)
      return seen.current.writes.remove(session.id, query)
    })
    expect(named(seen.current.next, session.title).length).toBeLessThan(count)
    await act(() => seen.current.client.invalidateQueries())
    await pass()
    expect(named(seen.current.next, session.title)).toEqual([])
    expect(hasHabit(seen.current, session.title)).toBe(false)
  })

  it('does not take away a past session, which the server keeps', async () => {
    const all = await source.getSchedule({ from: '2027-01-03', to: '2027-01-04' })
    const past = all.ok ? all.data.events.find(({ title }) => title === 'Read a chapter')! : null
    const seen = await open(past!.id)
    const count = named(seen.current.now, 'Read a chapter').length
    stopLoads()
    const query = { scope: 'series', seriesSeen: past!.seriesId! } as const
    expect(await write(() => seen.current.writes.remove(past!.id, query))).toEqual({
      outcome: 'deleted',
    })
    expect(named(seen.current.now, 'Read a chapter')).toHaveLength(count)
  })

  it('takes away a series by an event that is not loaded', async () => {
    const session = await stored('Read a chapter')
    stopLoads()
    const seen = await open(session.id)
    const query = deleteQuery(session, { scope: 'series' })
    expect(await write(() => seen.current.writes.remove(session.id, query))).toEqual({
      outcome: 'deleted',
    })
    expect(seen.current.event.status).toBe('loading')
  })

  it('counts a series that is gone already as deleted, and keeps the event', async () => {
    const run = await stored('Grocery run')
    const seen = await open(run.id)
    const query = { scope: 'series', seriesSeen: NEW.id } as const
    expect(await write(() => seen.current.writes.remove(run.id, query))).toEqual({
      outcome: 'deleted',
    })
    await pass()
    expect(named(seen.current.now, run.title)).toHaveLength(1)
  })

  it('answers with the event when its series is another one by now', async () => {
    const session = await stored('Read a chapter')
    const seen = await open(session.id)
    const query = { scope: 'series', seriesSeen: NEW.id } as const
    expect(await write(() => seen.current.writes.remove(session.id, query))).toEqual({
      outcome: 'changed_elsewhere',
      event: session,
    })
  })

  it('says why it was not deleted', async () => {
    const dentist = await stored('Dentist')
    const seen = await open(dentist.id)
    const remove = () => seen.current.writes.remove(dentist.id, { scope: 'event' })
    expect(await write(remove)).toEqual({ outcome: 'refused', code: 'event_fixed' })
    jest.spyOn(source, 'deleteEvent').mockResolvedValue(refused('not_in_series'))
    expect(await write(remove)).toEqual({ outcome: 'refused', code: 'not_in_series' })
    jest.spyOn(source, 'deleteEvent').mockResolvedValue(refused('event_changed'))
    expect(await write(remove)).toEqual({ outcome: 'refused', code: 'event_changed' })
    jest.spyOn(source, 'deleteEvent').mockResolvedValue(fails({ kind: 'offline' }))
    expect(await write(remove)).toEqual({ outcome: 'unknown', kind: 'offline' })
    expect(named(seen.current.now, 'Dentist')).toHaveLength(1)
  })
})

describe('previewSeriesDelete', () => {
  it.each(['not_found', 'not_in_series'] as const)(
    'loads the week and the habits again after %s',
    async (code) => {
      const session = await stored('Read a chapter')
      const seen = await open(session.id)
      jest.spyOn(source, 'getSeriesDeletePreview').mockResolvedValue(refused(code))
      const week = jest.spyOn(source, 'getSchedule')
      const habits = jest.spyOn(source, 'getHabits')

      await write(() => seen.current.writes.previewSeriesDelete(session.id))
      await pass()

      expect(week).toHaveBeenCalled()
      expect(habits).toHaveBeenCalledTimes(1)
    },
  )

  it('says what would stay', async () => {
    const session = await stored('Read a chapter')
    const seen = await open(session.id)
    const preview = () => seen.current.writes.previewSeriesDelete(session.id)
    expect(await write(preview)).toMatchObject({
      outcome: 'loaded',
      preview: { title: session.title, keptSessions: 0 },
    })
    jest.spyOn(source, 'getSeriesDeletePreview').mockResolvedValue(refused('not_in_series'))
    expect(await write(preview)).toEqual({ outcome: 'refused', code: 'not_in_series' })
    jest.spyOn(source, 'getSeriesDeletePreview').mockResolvedValue(fails({ kind: 'server' }))
    expect(await write(preview)).toEqual({ outcome: 'unknown', kind: 'server' })
  })
})

describe('a write that no answer came to', () => {
  const lost = fails({ kind: 'offline' })

  it('loads again the weeks a new event would be in', async () => {
    const seen = await open()
    jest.spyOn(source, 'createEvent').mockImplementation(async (request) => {
      await createDemoWrite(request)
      return lost
    })
    const habits = jest.spyOn(source, 'getHabits')
    await write(() => seen.current.writes.create(NEW))
    await pass()
    expect(named(seen.current.now, NEW.title)).toHaveLength(1)
    expect(seen.current.event).toMatchObject({ status: 'ready' })
    expect(habits).not.toHaveBeenCalled()
  })

  it.each([
    ['kept its time', {}],
    [
      'was moved to another week',
      { startAt: `${NEXT_WEEK}T18:00:00.000Z`, endAt: `${NEXT_WEEK}T18:45:00.000Z` },
    ],
  ])('loads again what an edit touches, of an event that %s', async (_, time) => {
    const run = await stored('Grocery run')
    const seen = await open(run.id)
    const { editEvent } = source
    jest.spyOn(source, 'editEvent').mockImplementation(async (...args) => {
      await editEvent(...args)
      return lost
    })
    const answer = await write(() =>
      seen.current.writes.edit(run.id, change(run, { title: 'Market', ...time })),
    )
    await pass()
    expect(answer).toEqual({ outcome: 'unknown', kind: 'offline' })
    const [range, other] =
      'startAt' in time
        ? [seen.current.next, seen.current.now]
        : [seen.current.now, seen.current.next]
    expect(named(range, 'Market')).toHaveLength(1)
    expect(named(other, run.title)).toEqual([])
  })

  it.each(['server', 'unreadable'] as const)(
    'loads again after a delete, and keeps what is loaded, after %s',
    async (kind) => {
      const run = await stored('Grocery run')
      const seen = await open(run.id)
      jest.spyOn(source, 'deleteEvent').mockResolvedValue(fails({ kind }))
      const week = jest.spyOn(source, 'getSchedule').mockReturnValue(NEVER)
      await write(() => seen.current.writes.remove(run.id, { scope: 'event' }))
      await pass()
      expect(week).toHaveBeenCalled()
      expect(named(seen.current.now, run.title)).toHaveLength(1)
    },
  )

  it('loads nothing again when the server did not take the request', async () => {
    const seen = await open()
    jest.spyOn(source, 'createEvent').mockResolvedValue(fails({ kind: 'rate_limited' }))
    const week = jest.spyOn(source, 'getSchedule')
    await write(() => seen.current.writes.create(NEW))
    await pass()
    expect(week).not.toHaveBeenCalled()
  })
})

it('keeps the line about a failed refresh on a week that a write patches', async () => {
  const run = await stored('Grocery run')
  const seen = await open(run.id)
  jest.spyOn(source, 'getSchedule').mockResolvedValue(fails({ kind: 'server' }))
  await act(() => seen.current.now.refresh())
  await pass(5_000)
  expect(seen.current.now.stale).toBe('failed')
  jest.spyOn(source, 'getSchedule').mockReturnValue(NEVER)

  await write(() => seen.current.writes.edit(run.id, change(run, { title: 'Market' })))

  expect(named(seen.current.now, 'Market')).toHaveLength(1)
  expect(seen.current.now.stale).toBe('failed')
})

it('gives each new event an id of its own', () => {
  expect(newEventId()).toBe('id-1')
  expect(newEventId()).toBe('id-2')
})

describe('an event that is loaded again', () => {
  it('is shown as the server holds it now', async () => {
    const run = await stored('Grocery run')
    const seen = await open()
    const now = { ...run, title: 'Market' }
    stopLoads()
    jest.spyOn(source, 'getEvent').mockResolvedValueOnce({ ok: true, data: now })
    expect(await write(() => seen.current.writes.loadAgain(run))).toEqual(now)
    expect(named(seen.current.now, 'Market')).toHaveLength(1)
    expect(named(seen.current.now, 'Grocery run')).toEqual([])
  })

  it('leaves the calendar when it is not there any more', async () => {
    const run = await stored('Grocery run')
    const seen = await open()
    stopLoads()
    jest.spyOn(source, 'getEvent').mockResolvedValueOnce(refused('not_found'))
    expect(await write(() => seen.current.writes.loadAgain(run))).toBe('gone')
    expect(named(seen.current.now, 'Grocery run')).toEqual([])
  })

  it.each(['offline', 'server', 'unreadable', 'rate_limited'] as const)(
    'stays as it is after %s',
    async (kind) => {
      const run = await stored('Grocery run')
      const seen = await open()
      stopLoads()
      jest.spyOn(source, 'getEvent').mockResolvedValueOnce(fails({ kind }))
      expect(await write(() => seen.current.writes.loadAgain(run))).toBeNull()
      expect(named(seen.current.now, 'Grocery run')).toHaveLength(1)
    },
  )

  it('of a series loads the weeks of the others again', async () => {
    const past = await stored('Morning stretch')
    const seen = await open()
    const week = jest.spyOn(source, 'getSchedule')
    week.mockClear()
    await write(() => seen.current.writes.loadAgain(past))
    await pass()
    expect(week.mock.calls.map(([{ from }]) => from)).toContain('2027-01-10')
  })
})

it('takes a move that landed late and is sent again as saved, and moves nothing twice', async () => {
  const run = await stored('Grocery run')
  const seen = await open()
  const later = (time: string): string => new Date(Date.parse(time) + 3_600_000).toISOString()
  const time = { startAt: later(run.startAt!), endAt: later(run.endAt!) }
  const sent = change(run, time)
  await source.editEvent(run.id, sent)
  const answer = await write(() => seen.current.writes.edit(run.id, sent))
  expect(answer).toMatchObject({ outcome: 'saved', event: time })
  expect(await stored('Grocery run')).toMatchObject(time)
})
