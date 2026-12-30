import { act, renderHook } from '@testing-library/react-native'
import { focusManager } from '@tanstack/react-query'
import type { ReactElement, ReactNode } from 'react'

import { createDemoSource } from '@/demo/demo-source'
import type { SaveCheckInRequest } from '@/api/contract'
import { createCheckInQueue, type CheckInQueue } from '@/features/check-in-queue/check-in-queue'
import type { ScheduleEvent } from '@/pure/types'
import { createMemoryStore, type KeyValueStore } from '@/storage/key-value'

import { DataProvider } from './DataProvider'
import type { ApiFailure, CybondSource } from './source'
import { useCalendarRange } from './useCalendarRange'
import { useSaveCheckIn } from './useSaveCheckIn'
import { useWeek } from './useWeek'

const SECOND = 1_000
const NEVER = new Promise<never>(() => undefined)
const PLANNED = 'Strength at home'
const TODAY = '2027-01-05'

let source: CybondSource
let store: KeyValueStore
let queue: CheckInQueue
let send: jest.SpyInstance<
  ReturnType<CybondSource['saveCheckIn']>,
  Parameters<CybondSource['saveCheckIn']>
>
let planned: ScheduleEvent
let clockFails: boolean

const wait = (ms = 1_500): Promise<void> => act(() => jest.advanceTimersByTimeAsync(ms))
const fails = (error: ApiFailure): void => void send.mockResolvedValue({ ok: false, error })

const yes = (note = 'Fine'): SaveCheckInRequest => ({
  kind: 'day',
  answer: 'did',
  note,
  checkedInAt: new Date().toISOString(),
})
const results = (status: 'done' | 'skipped'): SaveCheckInRequest => ({
  kind: 'session',
  routeId: 'full',
  results: [{ itemId: 'warm-up', status }],
  checkedInAt: new Date().toISOString(),
})

function makeQueue(): CheckInQueue {
  return createCheckInQueue({
    store,
    account: 'signed-in',
    send: (eventId, checkIn) => source.saveCheckIn(eventId, checkIn),
    isCurrent: () => true,
    now: () => {
      if (clockFails) throw new Error('clock')
      return new Date()
    },
  })
}

async function open(dates: readonly string[] = [TODAY]) {
  queue = makeQueue()
  const wrapper = ({ children }: { readonly children: ReactNode }): ReactElement => (
    <DataProvider mode="live" makeSource={() => source} store={store} queue={queue}>
      {children}
    </DataProvider>
  )
  /** The status of the planned event at each render. */
  const seen: (string | undefined)[] = []
  const { result, rerender, unmount } = await renderHook(
    (dates: readonly string[]) => {
      const shown = useWeek()
      const events = shown.status === 'ready' ? shown.events : []
      seen.push(events.find(({ id }) => id === planned.id)?.status)
      return { week: shown, calendar: useCalendarRange(dates), save: useSaveCheckIn() }
    },
    { wrapper, initialProps: dates },
  )
  await wait()
  const week = () => {
    const { week: now } = result.current
    if (now.status !== 'ready') throw new Error(`The week is ${now.status}`)
    return now
  }
  const save = async (request: SaveCheckInRequest, eventId = planned.id): Promise<unknown> => {
    const saving = result.current.save(eventId, request)
    await wait(5 * SECOND)
    return saving
  }
  /** Without waiting for the answer. */
  const start = (request: SaveCheckInRequest): Promise<unknown> =>
    result.current.save(planned.id, request)
  const count = () => week().habits?.habits.find(({ id }) => id === planned.seriesId)
  const calendar = () => result.current.calendar
  return { week, calendar, save, start, count, seen, show: rerender, unmount }
}

beforeEach(async () => {
  jest.useFakeTimers()
  clockFails = false
  // A Tuesday.
  jest.setSystemTime(new Date(2027, 0, 5, 17, 0))
  source = createDemoSource()
  store = createMemoryStore()
  send = jest.spyOn(source, 'saveCheckIn')
  const day = await source.getSchedule({ from: '2027-01-05', to: '2027-01-05' })
  planned = (day.ok ? day.data.events : []).find(({ title }) => title === PLANNED)!
})

afterEach(() => {
  focusManager.setFocused(undefined)
  jest.useRealTimers()
})

it.each([
  { kind: 'offline' },
  { kind: 'server', status: 500 },
  { kind: 'unauthorized', status: 401 },
  { kind: 'rate_limited', status: 429 },
  { kind: 'unreadable' },
] as const)('answers that it waits after %j', async (failure) => {
  const app = await open()
  fails(failure)
  expect(await app.save(yes())).toEqual({ ok: true, delivery: 'waiting' })
  expect(queue.list().waiting).toHaveLength(1)
})

it('gives the same habits and events while nothing changes, also with one that waits', async () => {
  const app = await open()
  const before = app.count()!.completedThisWeek
  send.mockReturnValue(NEVER)
  await app.save(yes())
  const { habits, events } = app.week()
  expect(app.count()!.completedThisWeek).toBe(before + 1)

  // A minute later the clock has every screen drawn again.
  const { nowMs } = app.week()
  await wait(60 * SECOND)
  expect(app.week().nowMs).toBeGreaterThan(nowMs)
  expect(app.week().habits).toBe(habits)
  expect(app.week().events).toBe(events)
})

it('takes a session as done unless all of it was skipped', async () => {
  const app = await open()
  const statusNow = () => app.week().events.find(({ id }) => id === planned.id)?.status
  fails({ kind: 'server', status: 500 })
  await app.save(results('done'))
  expect(statusNow()).toBe('completed')
  await app.save(results('skipped'))
  expect(statusNow()).toBe('pending')
})

it('says so when a yes or no comes after results that wait', async () => {
  const app = await open()
  fails({ kind: 'server', status: 500 })
  await app.save(results('done'))
  expect(await app.save(yes())).toEqual({
    ok: false,
    why: 'refused',
    code: 'session_check_in_exists',
    isShown: false,
  })
  expect(queue.list().waiting).toHaveLength(1)
})

it('hands over the newer check-in the server kept', async () => {
  const app = await open()
  const checkIn = { kind: 'day', answer: 'didnt', note: null, checkedInAt: '2027-01-05T23:00:00Z' }
  send.mockResolvedValue({ ok: true, data: { outcome: 'kept_newer', checkIn } as never })
  expect(await app.save(yes())).toEqual({ ok: true, delivery: 'sent', keptNewer: checkIn })
  // Its results would be lost, so those are shown.
  expect(await app.save(results('done'))).toMatchObject({ ok: false, isShown: true })
  expect(queue.list().refused).toMatchObject([{ code: 'kept_newer' }])
})

it('sends what joins the list without a tap, such as what an earlier sign-in left', async () => {
  await open()
  const waiting = [{ eventId: planned.id, checkIn: yes() }]
  await act(() => queue.take({ waiting, refused: [], unreadable: [] }))
  await wait(100)
  expect(send).toHaveBeenCalledTimes(1)
})

/** Another event of the day, without a check-in. */
function otherOf(app: Awaited<ReturnType<typeof open>>): ScheduleEvent {
  return app.week().events.find(({ id, checkIn }) => id !== planned.id && checkIn === null)!
}

it('takes in the answers of a round it did not begin, but joined', async () => {
  const app = await open()
  const other = otherOf(app)
  let goOn = (): void => undefined
  const held = new Promise<void>((resolve) => (goOn = resolve))
  send.mockImplementationOnce(async (...asked) => {
    await held
    return source.saveCheckIn(...asked)
  })
  await act(async () => {
    await queue.enqueue(other.id, yes())
    void queue.flush()
  })
  const saving = app.save(yes())
  goOn()
  expect(await saving).toEqual({ ok: true, delivery: 'sent' })

  const answered = app.week().events.filter(({ id }) => id === planned.id || id === other.id)
  expect(answered.map(({ status }) => status)).toEqual(['completed', 'completed'])
})

it('answers "sent" for one that was sent while the round goes on, and shows it at once', async () => {
  const app = await open()
  const other = otherOf(app)
  const { saveCheckIn } = createDemoSource()
  send.mockImplementation((eventId, checkIn) =>
    eventId === other.id ? NEVER : saveCheckIn(eventId, checkIn),
  )
  let saved: unknown
  await act(async () => {
    // The other one joins the round while the first is on its way.
    const first = app.start(yes())
    await queue.enqueue(other.id, yes())
    void first.then((answer) => (saved = answer))
    await jest.advanceTimersByTimeAsync(1_000)
  })
  expect(send).toHaveBeenCalledTimes(2)
  expect(saved).toEqual({ ok: true, delivery: 'sent' })
  expect(queue.list().waiting).toMatchObject([{ eventId: other.id }])
})

it('never shows an answered one as unanswered in between', async () => {
  const app = await open()
  const from = app.seen.length
  jest.spyOn(source, 'getSchedule').mockReturnValue(NEVER)
  await app.save(yes())
  const statuses = app.seen.slice(from)
  const first = statuses.indexOf('completed')
  expect(first).toBeGreaterThanOrEqual(0)
  expect(new Set(statuses.slice(first))).toEqual(new Set(['completed']))
})

it('keeps the sent one on the phone in the week before the queue lets go of it', async () => {
  const app = await open()
  const writes: string[] = []
  const { setItem } = store
  jest.spyOn(store, 'setItem').mockImplementation((key, value) => {
    const isWeek = key.includes('week')
    if (isWeek && value.includes('Kept early')) writes.push('week')
    if (key.includes('check-ins') && !value.includes('Kept early')) writes.push('queue')
    return setItem(key, value)
  })
  await app.save(yes('Kept early'))
  expect(writes.slice(0, 2)).toEqual(['week', 'queue'])
})

it('loads the event, the week and the habits again after a round with only refusals', async () => {
  const app = await open()
  const loads = [jest.spyOn(source, 'getSchedule'), jest.spyOn(source, 'getHabits')]
  fails({ kind: 'refused', status: 409, code: 'plan_mismatch' })
  await app.save(yes())
  for (const load of loads) expect(load).toHaveBeenCalled()
  expect(app.week().events.find(({ id }) => id === planned.id)?.checkIn).toBeNull()
})

it('takes no older refusal of the event for its own', async () => {
  const app = await open()
  fails({ kind: 'refused', status: 409, code: 'plan_mismatch' })
  await app.save(results('done'))
  expect(queue.list().refused).toHaveLength(1)
  fails({ kind: 'server', status: 500 })
  expect(await app.save(yes())).toEqual({ ok: true, delivery: 'waiting' })
})

describe('the calendar', () => {
  const SATURDAY = '2027-01-09'
  const SUNDAY = '2027-01-10'

  it('has what waits in its events and its counts, the same objects while nothing changes', async () => {
    const app = await open()
    send.mockReturnValue(NEVER)
    await app.save(yes())

    const { range, habits } = app.calendar()
    const event = range.events.find(({ id }) => id === planned.id)
    expect(event).toMatchObject({ status: 'completed', checkIn: { answer: 'did', note: 'Fine' } })
    expect(habits?.habits).toContainEqual(app.count())
    await wait(60 * SECOND)
    expect(app.calendar().range.events).toBe(range.events)
    expect(app.calendar().habits).toBe(habits)
  })

  it('has an answer in every loaded week, before any of them is loaded again', async () => {
    const day = await source.getSchedule({ from: SATURDAY, to: SATURDAY })
    const { id } = (day.ok ? day.data.events : [])[0]!
    // Both weeks bring the Saturday: its own, and the one that starts on the day after.
    const app = await open([SATURDAY, SUNDAY])
    jest.spyOn(source, 'getSchedule').mockReturnValue(NEVER)

    expect(await app.save(yes(), id)).toEqual({ ok: true, delivery: 'sent' })

    expect(queue.list().waiting).toEqual([])
    for (const dates of [[SATURDAY], [SUNDAY]]) {
      await app.show(dates)
      const event = app.calendar().range.events.find((one) => one.id === id)
      expect(event).toMatchObject({ status: 'completed', checkIn: { answer: 'did' } })
    }
  })

  it('sends what waits when it is pulled', async () => {
    const app = await open()
    fails({ kind: 'server', status: 500 })
    await app.save(yes())
    send.mockClear()

    await act(async () => app.calendar().range.refresh())
    await wait(100)

    expect(send).toHaveBeenCalledTimes(1)
  })
})

it('goes on after a round that broke', async () => {
  const app = await open()
  send.mockImplementationOnce(async () => {
    clockFails = true
    return { ok: false, error: { kind: 'offline' } }
  })
  expect(await app.save(yes())).toEqual({ ok: true, delivery: 'waiting' })
  clockFails = false
  expect(await app.save(yes('Again'))).toEqual({ ok: true, delivery: 'sent' })
  expect(app.week().events.find(({ id }) => id === planned.id)?.checkIn).toMatchObject({
    note: 'Again',
  })
})

it('waits for the app to come back when the pause ends behind another app', async () => {
  const app = await open()
  fails({ kind: 'server', status: 500 })
  const saving = app.save(yes())
  await act(async () => focusManager.setFocused(false))
  await saving
  await wait(60 * SECOND)
  expect(send).toHaveBeenCalledTimes(1)
  await act(async () => focusManager.setFocused(true))
  await wait(100)
  expect(send).toHaveBeenCalledTimes(2)
})

it('sends nothing more once the sign-in is gone from the screen', async () => {
  const app = await open()
  fails({ kind: 'server', status: 500 })
  await app.save(yes())
  const calls = send.mock.calls.length
  await app.unmount()
  await jest.advanceTimersByTimeAsync(600 * SECOND)
  expect(send).toHaveBeenCalledTimes(calls)
})

it('does not try again when the round ends after the sign-in is gone from the screen', async () => {
  const app = await open()
  let answer!: () => void
  send.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        answer = () => resolve({ ok: false, error: { kind: 'server', status: 500 } })
      }),
  )
  await app.save(yes())
  await app.unmount()
  answer()
  await jest.advanceTimersByTimeAsync(600 * SECOND)
  expect(send).toHaveBeenCalledTimes(1)
})

it('keeps the later tap when two are made while the first is on its way', async () => {
  const app = await open()
  let release = (): void => undefined
  const { saveCheckIn } = createDemoSource()
  send.mockImplementationOnce(async (...args) => {
    await new Promise<void>((resolve) => {
      release = resolve
    })
    return saveCheckIn(...args)
  })
  await app.save(yes('first'))
  const second = app.save(yes('second'))
  release()
  expect(await second).toEqual({ ok: true, delivery: 'sent' })
  const event = app.week().events.find(({ id }) => id === planned.id)
  expect(event?.checkIn).toMatchObject({ note: 'second' })
  expect(queue.list().waiting).toEqual([])
})

it('answers for the later tap when only the first got through', async () => {
  const app = await open()
  let release = (): void => undefined
  const { saveCheckIn } = createDemoSource()
  fails({ kind: 'server', status: 500 })
  send.mockImplementationOnce(async (...args) => {
    await new Promise<void>((resolve) => {
      release = resolve
    })
    return saveCheckIn(...args)
  })
  await app.save(yes('first'))
  const second = app.start(yes('second'))
  await wait(SECOND)
  release()
  await wait(SECOND)
  expect(await second).toEqual({ ok: true, delivery: 'waiting' })
  expect(queue.list().waiting).toMatchObject([{ checkIn: { note: 'second' } }])
  const event = app.week().events.find(({ id }) => id === planned.id)
  expect(event?.checkIn).toMatchObject({ note: 'second' })
})
