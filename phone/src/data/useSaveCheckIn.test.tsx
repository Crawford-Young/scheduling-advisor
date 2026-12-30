import { act, renderHook } from '@testing-library/react-native'
import type { ReactElement, ReactNode } from 'react'

import type { SaveCheckInRequest } from '@/api/contract'
import { createDemoSource } from '@/demo/demo-source'
import type { CheckIn, EventDetail } from '@/pure/types'
import { createMemoryStore } from '@/storage/key-value'

import { DataProvider } from './DataProvider'
import type { ApiFailure, CybondSource } from './source'
import { useEvent, type EventState } from './useEvent'
import { useSaveCheckIn, type SaveCheckIn } from './useSaveCheckIn'
import { useWeek } from './useWeek'
import type { WeekState } from './week-state'

const TITLE = 'Strength at home'
const NEVER = new Promise<never>(() => undefined)

/** The demo's answers, each of which a test can replace. */
let source: CybondSource
let eventId: string

interface Seen {
  readonly week: WeekState
  readonly event: EventState
  readonly save: SaveCheckIn
}

const settle = (): Promise<void> => act(() => jest.advanceTimersByTimeAsync(1_500))

/** Saves, and lets what it changed on the phone be drawn. */
async function save(seen: { readonly current: Seen }, answer?: 'did' | 'didnt'): Promise<void> {
  await act(async () => {
    await seen.current.save(eventId, request(answer))
    await jest.advanceTimersByTimeAsync(0)
  })
}

async function open(id = eventId): Promise<{ readonly current: Seen }> {
  const wrapper = ({ children }: { readonly children: ReactNode }): ReactElement => (
    <DataProvider mode="demo" makeSource={() => source} store={createMemoryStore()}>
      {children}
    </DataProvider>
  )
  const { result } = await renderHook(
    () => ({ week: useWeek(), event: useEvent(id), save: useSaveCheckIn() }),
    { wrapper },
  )
  await settle()
  return result
}

const request = (answer: 'did' | 'didnt' = 'did'): SaveCheckInRequest => ({
  kind: 'day',
  answer,
  note: null,
  checkedInAt: new Date().toISOString(),
})

function readyWeek({ week }: Seen): Extract<WeekState, { readonly status: 'ready' }> {
  if (week.status !== 'ready') throw new Error(`The week is ${week.status}`)
  return week
}
const count = (seen: Seen): number | undefined =>
  readyWeek(seen).habits?.habits.find(({ title }) => title === TITLE)?.completedThisWeek
const inWeek = (seen: Seen) => readyWeek(seen).events.find(({ id }) => id === eventId)
const detail = ({ event }: Seen): EventDetail => {
  if (event.status !== 'ready') throw new Error(`The event is ${event.status}`)
  return event.event
}

beforeEach(async () => {
  jest.useFakeTimers()
  // A Tuesday, before the session at half past five.
  jest.setSystemTime(new Date(2027, 0, 5, 17, 0))
  source = createDemoSource()
  const day = await source.getSchedule({ from: '2027-01-05', to: '2027-01-05' })
  if (!day.ok) throw new Error('The demo has no day')
  eventId = day.data.events.find(({ title }) => title === TITLE)!.id
})

afterEach(() => jest.useRealTimers())

describe('a saved check-in', () => {
  it('is sent as given, and everything that shows it is loaded again', async () => {
    const sent = jest.spyOn(source, 'saveCheckIn')
    const seen = await open()
    const loads = [
      jest.spyOn(source, 'getSchedule'),
      jest.spyOn(source, 'getHabits'),
      jest.spyOn(source, 'getEvent'),
    ]
    const body = request()

    let answer: unknown
    await act(async () => {
      answer = await seen.current.save(eventId, body)
    })
    await settle()

    expect(answer).toEqual({ ok: true, delivery: 'sent' })
    expect(sent).toHaveBeenCalledTimes(1)
    expect(sent).toHaveBeenCalledWith(eventId, body)
    for (const load of loads) expect(load).toHaveBeenCalled()
  })

  it('counts at once, and once when the reload lands', async () => {
    const seen = await open()
    const before = count(seen.current)!
    const { getHabits } = source
    let release = (): void => undefined
    const landed = new Promise<void>((resolve) => {
      release = resolve
    })
    jest.spyOn(source, 'getHabits').mockImplementation(async (query) => {
      await landed
      return getHabits(query)
    })

    await save(seen)
    expect(count(seen.current)).toBe(before + 1)
    expect(inWeek(seen.current)).toMatchObject({ status: 'completed', checkIn: { answer: 'did' } })
    expect(detail(seen.current).status).toBe('completed')

    release()
    await settle()
    expect(count(seen.current)).toBe(before + 1)
  })

  it('counts nothing for one that was already done, and takes one off when it is taken back', async () => {
    const seen = await open()
    const before = count(seen.current)!
    await save(seen)
    await settle()
    jest.spyOn(source, 'getHabits').mockReturnValue(NEVER)

    await save(seen)
    expect(count(seen.current)).toBe(before + 1)

    await act(() => jest.advanceTimersByTimeAsync(1_000))
    await save(seen, 'didnt')
    expect(count(seen.current)).toBe(before)
    expect(inWeek(seen.current)?.status).toBe('pending')
  })

  it('leaves the count alone for an event of another week', async () => {
    const { getEvent } = source
    jest.spyOn(source, 'getEvent').mockImplementation(async (id) => {
      const answer = await getEvent(id)
      if (!answer.ok) return answer
      return { ok: true, data: { ...answer.data, startAt: '2026-12-20T17:30:00.000Z' } }
    })
    const seen = await open()
    const before = count(seen.current)
    jest.spyOn(source, 'getHabits').mockReturnValue(NEVER)

    await save(seen)

    expect(count(seen.current)).toBe(before)
  })

  it('leaves the count alone for an event without a time', async () => {
    const { getEvent } = source
    jest.spyOn(source, 'getEvent').mockImplementation(async (id) => {
      const answer = await getEvent(id)
      return answer.ok ? { ok: true, data: { ...answer.data, startAt: null } } : answer
    })
    const seen = await open()
    const before = count(seen.current)
    jest.spyOn(source, 'getHabits').mockReturnValue(NEVER)

    await save(seen)

    expect(count(seen.current)).toBe(before)
  })

  it('is not undone by a load that was under way when it was saved', async () => {
    const seen = await open()
    const before = count(seen.current)!
    const old = await source.getHabits()
    let answerOld = (): void => undefined
    jest.spyOn(source, 'getHabits').mockImplementationOnce(
      () =>
        new Promise<Awaited<ReturnType<CybondSource['getHabits']>>>((resolve) => {
          answerOld = () => resolve(old)
        }),
    )
    await act(async () => readyWeek(seen.current).refresh())

    await save(seen)
    answerOld()
    await settle()

    expect(count(seen.current)).toBe(before + 1)
  })

  it('works before the week or the event is loaded', async () => {
    jest.spyOn(source, 'getSchedule').mockReturnValue(NEVER)
    jest.spyOn(source, 'getHabits').mockReturnValue(NEVER)
    jest.spyOn(source, 'getEvent').mockReturnValue(NEVER)
    const seen = await open()

    await act(async () => {
      expect(await seen.current.save(eventId, request())).toMatchObject({ ok: true })
    })

    expect(seen.current.week.status).toBe('loading')
    expect(seen.current.event.status).toBe('loading')
  })

  it('hands over the newer one the event already had', async () => {
    const theirs: CheckIn = {
      kind: 'day',
      answer: 'didnt',
      note: 'Rested',
      checkedInAt: '2027-01-05T18:00:00.000Z',
    }
    jest
      .spyOn(source, 'saveCheckIn')
      .mockResolvedValue({ ok: true, data: { outcome: 'kept_newer', checkIn: theirs } })
    const seen = await open()

    await act(async () => {
      expect(await seen.current.save(eventId, request())).toEqual({
        ok: true,
        delivery: 'sent',
        keptNewer: theirs,
      })
    })
  })
})

describe('a check-in that was not saved', () => {
  const failWith = (error: ApiFailure): void => {
    jest.spyOn(source, 'saveCheckIn').mockResolvedValue({ ok: false, error })
  }

  it('says why, and changes nothing', async () => {
    failWith({ kind: 'offline' })
    const seen = await open()
    const before = seen.current
    const load = jest.spyOn(source, 'getEvent')

    await act(async () => {
      expect(await seen.current.save(eventId, request())).toEqual({ ok: false, kind: 'offline' })
    })
    await settle()

    expect(count(seen.current)).toBe(count(before))
    expect(detail(seen.current)).toBe(detail(before))
    expect(load).not.toHaveBeenCalled()
  })

  describe('and is saved again', () => {
    const MINUTE = 60_000
    /** Saves a new tap, and gives the moment that was sent. */
    async function tap(seen: { readonly current: Seen }, answer?: 'did' | 'didnt') {
      const sent = jest.mocked(source.saveCheckIn)
      await act(() => jest.advanceTimersByTimeAsync(MINUTE))
      const now = new Date().toISOString()
      await save(seen, answer)
      return { sent: sent.mock.calls.at(-1)![1].checkedInAt, now }
    }
    const failing = (kind: ApiFailure['kind']): jest.SpyInstance =>
      jest.spyOn(source, 'saveCheckIn').mockResolvedValue({ ok: false, error: { kind } })

    it.each(['offline', 'server', 'unreadable', 'rate_limited', 'unauthorized'] as const)(
      'unchanged after %s, it goes out with the moment of the first tap',
      async (kind) => {
        const seen = await open()
        failing(kind)
        const first = await tap(seen)
        expect(first.sent).toBe(first.now)
        expect((await tap(seen)).sent).toBe(first.now)
        expect((await tap(seen)).sent).toBe(first.now)
      },
    )

    it('changed, it gets a new moment, and so does changing it back', async () => {
      const seen = await open()
      failing('offline')
      await tap(seen, 'did')
      const other = await tap(seen, 'didnt')
      expect(other.sent).toBe(other.now)
      const back = await tap(seen, 'did')
      expect(back.sent).toBe(back.now)
    })

    it('after an answer, the same check-in is a new one', async () => {
      const seen = await open()
      const sent = jest.spyOn(source, 'saveCheckIn')
      await tap(seen)
      const saved = await tap(seen)
      expect(saved.sent).toBe(saved.now)

      sent.mockResolvedValueOnce({
        ok: false,
        error: { kind: 'refused', status: 400, code: 'clock_ahead' },
      })
      await tap(seen)
      const afterRefusal = await tap(seen)
      expect(afterRefusal.sent).toBe(afterRefusal.now)
    })
  })

  it('loads the event again when it was refused for good', async () => {
    failWith({ kind: 'refused', status: 409, code: 'plan_mismatch' })
    const seen = await open()
    const load = jest.spyOn(source, 'getEvent')

    await act(async () => {
      expect(await seen.current.save(eventId, request())).toEqual({
        ok: false,
        kind: 'refused',
        status: 409,
        code: 'plan_mismatch',
      })
    })
    await settle()

    expect(load).toHaveBeenCalledWith(eventId)
  })
})

describe('useEvent', () => {
  const answerWith = (error: ApiFailure): jest.SpyInstance =>
    jest.spyOn(source, 'getEvent').mockResolvedValue({ ok: false, error })

  it.each([
    ['offline', { kind: 'offline' }],
    ['failed', { kind: 'server', status: 500 }],
  ] as const)('is %s until it is asked again', async (reason, failure) => {
    const failing = answerWith(failure)
    const seen = await open()
    expect(seen.current.event).toMatchObject({ status: 'error', reason })

    failing.mockRestore()
    const { event } = seen.current
    await act(async () => void (event.status === 'error' && event.retry()))
    await settle()

    expect(detail(seen.current).title).toBe(TITLE)
  })

  it('keeps what is loaded through a failed reload, but not when the event is gone', async () => {
    const seen = await open()
    const failing = answerWith({ kind: 'server', status: 500 })
    await save(seen)
    await settle()
    expect(detail(seen.current).title).toBe(TITLE)
    failing.mockRestore()

    answerWith({ kind: 'refused', status: 404, code: 'not_found' })
    await save(seen)
    await settle()
    expect(seen.current.event).toMatchObject({ status: 'error', reason: 'gone' })
  })

  it('has the week loaded again when the event is gone, which may still list it', async () => {
    const load = jest.spyOn(source, 'getSchedule')
    jest.spyOn(source, 'getEvent').mockImplementation(async () => {
      await jest.advanceTimersByTimeAsync(500)
      return { ok: false, error: { kind: 'refused', status: 404, code: 'not_found' } }
    })

    await open()

    // The week is two calls, and so is loading it again.
    expect(load).toHaveBeenCalledTimes(4)
  })
})
