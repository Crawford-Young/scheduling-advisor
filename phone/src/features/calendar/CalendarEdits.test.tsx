import 'react-native-gesture-handler/jestSetup'
import { act, fireEvent, render, screen } from '@testing-library/react-native'
import { AccessibilityInfo } from 'react-native'
import { createGestureController } from 'react-native-gesture-handler/jest-utils'

import { DataProvider } from '@/data/DataProvider'
import type { ApiFailure, ApiResult, CybondSource, ScheduleQuery } from '@/data/source'
import { createDemoSource } from '@/demo/demo-source'
import { localDateOf } from '@/pure/days'
import type { EventDetail, Schedule, ScheduleEvent } from '@/pure/types'
import { createMemoryStore } from '@/storage/key-value'

import { CalendarTab } from './CalendarTab'
import { SIZES } from './sizes'
import { at, makeEvent, TODAY } from './testing'

let mockIds = 0
jest.mock('expo-crypto', () => ({ randomUUID: () => `new-${String((mockIds += 1))}` }))
jest.mock('expo-haptics', () => ({
  impactAsync: () => Promise.resolve(),
  ImpactFeedbackStyle: { Light: 'light' },
}))
jest.mock('expo-router', () => ({ router: { navigate: jest.fn() } }))
jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 47, left: 0, right: 0, bottom: 34 }),
}))
jest
  .spyOn(Intl.DateTimeFormat.prototype, 'resolvedOptions')
  .mockImplementation(
    () => ({ timeZone: 'UTC', hourCycle: 'h12' }) as Intl.ResolvedDateTimeFormatOptions,
  )

const HOUR = SIZES.day.hour
const HIDDEN = { includeHiddenElements: true }
const SWIM = makeEvent('Swim', at('13:00'), at('14:00'))
const READ = makeEvent('Read', at('15:00'), at('16:00'))
const OFFLINE: ApiResult<never> = { ok: false, error: { kind: 'offline' } }

const detailOf = (event: ScheduleEvent): EventDetail => ({
  ...event,
  description: `About ${event.title}`,
  plan: null,
})
const saved = (event: EventDetail) => ({ ok: true, data: { outcome: 'saved', event } }) as const
const refused = (code: ApiFailure['code'], event?: EventDetail): ApiResult<never> => ({
  ok: false,
  error: { kind: 'refused', status: 409, ...(code && { code }), ...(event && { event }) },
})

/** What the made-up server holds. */
let events: readonly ScheduleEvent[]
let source: jest.Mocked<CybondSource>
let say: jest.SpiedFunction<typeof AccessibilityInfo.announceForAccessibility>

function put(event: EventDetail): void {
  const startAt = event.startAt!
  const listed = { ...event, startAt, localDate: localDateOf(startAt, 'UTC') }
  events = [...events.filter(({ id }) => id !== event.id), listed]
}

function makeSource(): jest.Mocked<CybondSource> {
  const none = async (): Promise<ApiResult<never>> => refused(undefined)
  return {
    getProfile: jest.fn(none),
    getHabits: jest.fn(none),
    getSchedule: jest.fn(async ({ from, to }: ScheduleQuery): Promise<ApiResult<Schedule>> => ({
      ok: true,
      data: {
        timeZone: 'UTC',
        from,
        to,
        events: events.filter(({ localDate }) => localDate >= from && localDate <= to),
        truncated: false,
      },
    })),
    getEvent: jest.fn(async (id: string): Promise<ApiResult<EventDetail>> => {
      const event = events.find((one) => one.id === id)
      return event === undefined ? refused('not_found') : { ok: true, data: detailOf(event) }
    }),
    saveCheckIn: jest.fn(),
    createEvent: jest.fn(async ({ id, title, startAt, endAt }) => {
      const event = detailOf(makeEvent(id, startAt, endAt, { title }))
      put(event)
      return saved(event) as never
    }),
    editEvent: jest.fn(async (id, { title, startAt, endAt }) => {
      const event = events.find((one) => one.id === id)!
      const changed = { ...event, ...(title && { title }), ...(startAt && { startAt, endAt }) }
      put(detailOf(changed))
      return saved(detailOf(changed)) as never
    }),
    deleteEvent: jest.fn<
      ReturnType<CybondSource['deleteEvent']>,
      Parameters<CybondSource['deleteEvent']>
    >(async (id) => {
      events = events.filter((event) => event.id !== id)
      return { ok: true, data: { outcome: 'deleted' } } as never
    }),
    getSeriesDeletePreview: jest.fn(),
  }
}

/** Longer than a double tap. */
const pass = (ms = 1_000): Promise<void> => act(() => jest.advanceTimersByTimeAsync(ms))

async function open(view = 'day'): Promise<void> {
  const store = createMemoryStore()
  await store.setItem('cybond.calendar.view', view)
  await render(
    <DataProvider mode="demo" makeSource={() => source} store={store}>
      <CalendarTab />
    </DataProvider>,
  )
  await pass()
}

/** The last one of that name: a sheet comes after the screen it is over. */
const button = (name: string | RegExp) => screen.getAllByRole('button', { name }).at(-1)!
const press = async (name: string | RegExp): Promise<void> => {
  await fireEvent.press(button(name))
  await pass()
}
const type = (title: string) => fireEvent.changeText(screen.getByLabelText('Title'), title)
const details = (title: string) => screen.queryByRole('header', { name: title })
const block = (title: string) => screen.queryByRole('button', { name: new RegExp(`^${title}`) })
const proposed = () => screen.queryByTestId('proposed-event', HIDDEN)

async function tapEmpty(day: string, nativeEvent: object): Promise<void> {
  await fireEvent.press(screen.getByTestId(`empty ${day}`, HIDDEN), { nativeEvent })
  await pass()
}

/** Holds an event of today and lets it go that many hours later. */
async function drag(id: string, hours: number): Promise<void> {
  const down = { x: 20, y: 5, absoluteX: 200, absoluteY: 300, numberOfPointers: 1 }
  const there = { ...down, y: 5 + hours * HOUR, absoluteY: 300 + hours * HOUR }
  await act(async () => {
    const gesture = createGestureController(`drag ${id} ${TODAY}`)
    gesture.begin(down)
    gesture.activate(down)
    gesture.update(there)
    gesture.end(there)
  })
  await act(() => jest.advanceTimersByTimeAsync(0))
}
const modals = () => screen.container.queryAll(({ type }) => type === 'Modal')
const standsAt = (title: string, time: string): boolean =>
  screen.queryByRole('button', { name: new RegExp(`^${title}, .*${time}`) }) !== null

/** Answers of the server that wait until the test gives them. */
function holdEdits(): ((answer: ApiResult<never> | 'save') => Promise<void>)[] {
  const answers: ((answer: ApiResult<never> | 'save') => Promise<void>)[] = []
  const real = source.editEvent.getMockImplementation()!
  source.editEvent.mockImplementation(
    (id, request) =>
      new Promise((resolve) => {
        answers.push(async (answer) => {
          resolve(answer === 'save' ? await real(id, request) : answer)
          await pass()
        })
      }),
  )
  return answers
}

beforeEach(() => {
  jest.useFakeTimers({ now: Date.parse(at('12:05')) })
  mockIds = 0
  events = [SWIM, READ]
  source = makeSource()
  say = jest.spyOn(AccessibilityInfo, 'announceForAccessibility').mockReturnValue(undefined)
})
afterEach(() => {
  jest.useRealTimers()
})

describe('a new event', () => {
  it('starts with the plus at the next quarter of an hour, and shows in the grid once saved', async () => {
    await open()
    await press('Add event')
    expect(proposed()).toHaveStyle({ top: 12.25 * HOUR })
    await type('Water the plants')
    await press('Add event')

    expect(source.createEvent.mock.calls[0]?.[0]).toMatchObject({
      title: 'Water the plants',
      startAt: at('12:15'),
      endAt: at('13:00'),
    })
    expect(screen.queryByLabelText('Title')).toBeNull()
    expect(proposed()).toBeNull()
    expect(block('Water the plants')).toBeOnTheScreen()
  })

  it('is on the day on show, also in the agenda', async () => {
    await open('agenda')
    await press(/^Next/)
    await press('Add event')
    await type('Water the plants')
    await press('Add event')

    expect(source.createEvent.mock.calls[0]?.[0]).toMatchObject({
      startAt: at('12:15', '2027-01-12'),
    })
  })

  it.each([
    ['phone', { locationY: 17.4 * HOUR }],
    ['browser', { locationY: undefined, offsetY: 17.4 * HOUR }],
  ])('starts at the day and quarter hour tapped in a %s', async (_name, touch) => {
    await open('three-days')
    const hour = SIZES['three-days'].hour
    const key = 'offsetY' in touch ? 'offsetY' : 'locationY'
    await tapEmpty('2027-01-06', { ...touch, [key]: 17.4 * hour })
    await type('Water the plants')
    await press('Add event')

    expect(source.createEvent.mock.calls[0]?.[0]).toMatchObject({
      startAt: at('17:15', '2027-01-06'),
    })
  })

  it('stands in the grid with its title and time, and goes when the sheet is closed', async () => {
    await open()
    await tapEmpty(TODAY, { locationY: 17 * HOUR })
    expect(proposed()).toHaveTextContent('New event5:00 to 5:45 PM')
    await type('Water the plants')
    expect(proposed()).toHaveTextContent('Water the plants5:00 to 5:45 PM')

    // With the title empty again there is nothing to lose, so nothing is asked.
    await type('')
    await press('Close')

    expect(proposed()).toBeNull()
    expect(source.createEvent).not.toHaveBeenCalled()
  })
})

describe('an event that is open', () => {
  it('is edited, and shows what it is then', async () => {
    await open()
    await press(/^Swim/)
    await press('Edit')
    await type('Laps')
    await press('Save')

    expect(source.editEvent.mock.calls[0]?.[1]).toMatchObject({ title: 'Laps' })
    expect(details('Laps')).toBeOnTheScreen()
  })

  it('takes the calendar along to a week that was never loaded', async () => {
    const later = { startAt: at('13:00', '2027-02-02'), endAt: at('14:00', '2027-02-02') }
    await open()
    await press(/^Swim/)
    await press('Edit')
    source.editEvent.mockImplementation(async () => {
      put(detailOf({ ...SWIM, ...later, title: 'Laps' }))
      return saved(detailOf({ ...SWIM, ...later, title: 'Laps' }))
    })
    await type('Laps')
    await press('Save')

    expect(details('Laps')).toBeOnTheScreen()
    expect(screen.getByText('Tuesday, February 2')).toBeOnTheScreen()
    await press('Close')
    expect(button('February 2027, choose a date')).toBeOnTheScreen()
    expect(block('Laps')).toBeOnTheScreen()
  })

  it('closes when it is saved with no time left', async () => {
    source.editEvent.mockResolvedValue(saved({ ...detailOf(SWIM), startAt: null, endAt: null }))
    await open()
    await press(/^Swim/)
    await press('Edit')
    await type('Laps')
    await press('Save')

    expect(screen.queryByLabelText('Title')).toBeNull()
    expect(details('Swim')).toBeNull()
  })

  it('goes back to its details when the editor is closed', async () => {
    await open()
    await press(/^Swim/)
    await press('Edit')
    await press('Close')

    expect(details('Swim')).toBeOnTheScreen()
  })

  it('is deleted after a yes, which closes it and is said', async () => {
    await open()
    await press(/^Swim/)
    await press('Delete')
    expect(source.deleteEvent).not.toHaveBeenCalled()
    await press('Delete event')

    expect(details('Swim')).toBeNull()
    expect(block('Swim')).toBeNull()
    expect(say).toHaveBeenCalledWith('Event deleted')
  })

  it('stays open when the delete is cancelled', async () => {
    await open()
    await press(/^Swim/)
    await press('Delete')
    await press('Cancel')

    expect(details('Swim')).toBeOnTheScreen()
    expect(source.deleteEvent).not.toHaveBeenCalled()
  })

  it('says without a connection that nothing is known to be deleted', async () => {
    source.deleteEvent.mockResolvedValue(OFFLINE)
    await open()
    await press(/^Swim/)
    await press('Delete')
    await press('Delete event')

    expect(screen.getByText(/There is no connection, so the event may still/)).toBeOnTheScreen()
    await press('Close')
    expect(details('Swim')).toBeOnTheScreen()
  })

  it('has neither button before it is loaded', async () => {
    source.getEvent.mockReturnValue(new Promise(() => undefined))
    await open()
    await press(/^Swim/)

    expect(screen.queryByRole('button', { name: 'Edit' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Delete' })).toBeNull()
  })

  it('that did not load can still be deleted', async () => {
    source.getEvent.mockResolvedValue({ ok: false, error: { kind: 'server' } })
    await open()
    await press(/^Swim/)
    await pass(60_000)
    await press('Delete')
    await press('Delete event')

    expect(source.deleteEvent).toHaveBeenCalledWith('Swim', { scope: 'event' })
    expect(block('Swim')).toBeNull()
  })

  it('keeps its buttons while a load that failed is tried again, which starts once', async () => {
    source.getEvent.mockResolvedValue({ ok: false, error: { kind: 'server' } })
    await open()
    await press(/^Swim/)
    await pass(60_000)
    let answer: (value: ApiResult<EventDetail>) => void = () => undefined
    source.getEvent.mockClear()
    source.getEvent.mockReturnValue(new Promise((resolve) => (answer = resolve)))
    await press('Edit')

    expect(screen.getByText(/did not load/)).toBeOnTheScreen()
    await press('Edit')
    expect(source.getEvent).toHaveBeenCalledTimes(1)
    expect(screen.queryByLabelText('Title')).toBeNull()
    expect(button('Delete')).toBeOnTheScreen()

    await act(async () => answer({ ok: true, data: detailOf(SWIM) }))
    await pass()
    expect(screen.queryByText(/did not load/)).toBeNull()
    await press('Edit')
    expect(screen.getByDisplayValue('Swim')).toBeOnTheScreen()
  })

  it.each([
    ['offline', 'There is no connection, so this event can’t be edited now.'],
    ['server', 'This event did not load, so it can’t be edited now.'],
  ] as const)('that did not load (%s) says so to an edit, and tries again', async (kind, text) => {
    source.getEvent.mockResolvedValue({ ok: false, error: { kind } })
    await open()
    await press(/^Swim/)
    // Until its tries are over it is still loading.
    await pass(60_000)
    const asked = source.getEvent.mock.calls.length
    await press('Edit')

    expect(screen.queryByLabelText('Title')).toBeNull()
    expect(screen.getByText(text)).toBeOnTheScreen()
    expect(source.getEvent.mock.calls.length).toBeGreaterThan(asked)
    await pass(60_000)
    expect(button('Delete')).toBeOnTheScreen()
  })
})

describe('a session of a series that was dropped', () => {
  it('takes this and the later sessions along when "All in series" is answered', async () => {
    const demo = createDemoSource({ now: () => new Date(at('12:05')), timeZone: 'UTC' })
    source = demo as jest.Mocked<CybondSource>
    const title = 'Strength at home'
    const times = async (): Promise<readonly string[]> => {
      const answer = await demo.getSchedule({ from: '2027-01-03', to: '2027-01-09' })
      if (!answer.ok) throw new Error('refused')
      const found = answer.data.events.filter((event) => event.title === title)
      return found.map(({ startAt }) => startAt)
    }
    const listed = await demo.getSchedule({ from: TODAY, to: TODAY })
    const session = listed.ok && listed.data.events.find((event) => event.title === title)
    expect(await times()).toEqual(
      ['03', '05', '07', '09'].map((day) => at('17:30', `2027-01-${day}`)),
    )
    await open()
    await drag((session as ScheduleEvent).id, 1)
    await pass()
    await press('All in series')

    expect(await times()).toEqual([
      at('17:30', '2027-01-03'),
      ...['05', '07', '09'].map((day) => at('18:30', `2027-01-${day}`)),
    ])
    const moved = () => screen.getByRole('button', { name: /^Strength at home, .*6:30 to 7:30 PM/ })
    expect(moved()).toBeOnTheScreen()
    await press(/^Next/)
    await press(/^Next/)
    expect(moved()).toBeOnTheScreen()
  })
})

describe('an event that was dropped', () => {
  it('stays there while it is saved, and after', async () => {
    const answers = holdEdits()
    await open()
    await drag('Swim', 4)

    expect(source.editEvent.mock.calls[0]).toEqual([
      'Swim',
      {
        scope: 'event',
        timeSeen: { startAt: at('13:00'), endAt: at('14:00'), allDay: false },
        startAt: at('17:00'),
        endAt: at('18:00'),
      },
    ])
    expect(standsAt('Swim', '5:00 to 6:00 PM')).toBe(true)
    await answers[0]!('save')
    expect(standsAt('Swim', '5:00 to 6:00 PM')).toBe(true)
  })

  it('goes back when the question is cancelled', async () => {
    events = [{ ...SWIM, fixed: true }]
    await open()
    await drag('Swim', 4)
    await pass()
    expect(standsAt('Swim', '5:00 to 6:00 PM')).toBe(true)
    await press('Cancel')

    expect(standsAt('Swim', '1:00 to 2:00 PM')).toBe(true)
    expect(source.editEvent).not.toHaveBeenCalled()
  })

  it.each([
    ['refused', () => refused('series_has_fixed')],
    ['changed elsewhere', () => refused('event_changed', detailOf({ ...SWIM, title: 'Laps' }))],
  ])('goes back at once when it is %s, before the answer is closed', async (_name, answer) => {
    source.editEvent.mockResolvedValue(answer())
    await open()
    await drag('Swim', 4)
    await pass()

    expect(standsAt('Swim', '1:00 to 2:00 PM')).toBe(true)
    expect(button('Close')).toBeOnTheScreen()
    await press('Close')
    expect(screen.queryByRole('button', { name: 'Close' })).toBeNull()
  })

  it('stays while nobody knows, and is sent again as it was', async () => {
    source.editEvent.mockResolvedValueOnce(OFFLINE)
    await open()
    await drag('Swim', 4)
    await pass()
    expect(standsAt('Swim', '5:00 to 6:00 PM')).toBe(true)
    await press('Try again')

    expect(source.editEvent.mock.calls[1]).toEqual(source.editEvent.mock.calls[0])
    expect(screen.getByRole('button', { name: /^Swim, .*5:00 to 6:00 PM/ })).toBeOnTheScreen()
  })

  it('waits for the one before, and both stay where they were dropped', async () => {
    const answers = holdEdits()
    await open()
    await drag('Swim', 4)
    await drag('Read', 4)
    expect(source.editEvent).toHaveBeenCalledTimes(1)
    for (const answer of [0, 1]) {
      expect(standsAt('Swim', '5:00 to 6:00 PM')).toBe(true)
      expect(standsAt('Read', '7:00 to 8:00 PM')).toBe(true)
      await answers[answer]!('save')
    }

    expect(source.editEvent.mock.calls.map(([id]) => id)).toEqual(['Swim', 'Read'])
    expect(screen.getByRole('button', { name: /^Swim, .*5:00 to 6:00 PM/ })).toBeOnTheScreen()
    expect(screen.getByRole('button', { name: /^Read, .*7:00 to 8:00 PM/ })).toBeOnTheScreen()
  })

  it('twice is sent the second time from where the first one left it', async () => {
    const answers = holdEdits()
    await open()
    await drag('Swim', 4)
    await drag('Swim', 2)
    expect(standsAt('Swim', '7:00 to 8:00 PM')).toBe(true)
    await answers[0]!('save')

    expect(source.editEvent.mock.calls[1]?.[1]).toMatchObject({
      timeSeen: { startAt: at('17:00') },
      startAt: at('19:00'),
    })
    expect(standsAt('Swim', '7:00 to 8:00 PM')).toBe(true)
    await answers[1]!('save')
    expect(standsAt('Swim', '7:00 to 8:00 PM')).toBe(true)
  })

  it('again after a first drop that was refused is sent from where it was', async () => {
    const answers = holdEdits()
    await open()
    await drag('Swim', 4)
    await drag('Swim', 2)
    await answers[0]!(refused('series_has_fixed'))
    // The second drop still counts.
    expect(standsAt('Swim', '7:00 to 8:00 PM')).toBe(true)
    await press('Close')

    expect(source.editEvent.mock.calls[1]?.[1]).toMatchObject({
      timeSeen: { startAt: at('13:00') },
      startAt: at('19:00'),
    })
  })

  it('and dragged back before its turn is not sent at all', async () => {
    const answers = holdEdits()
    await open()
    await drag('Read', 4)
    await drag('Swim', 4)
    await drag('Swim', -4)
    expect(standsAt('Swim', '1:00 to 2:00 PM')).toBe(true)
    await answers[0]!('save')

    expect(source.editEvent).toHaveBeenCalledTimes(1)
  })

  it('stands there in every view and on another date while it is saved', async () => {
    holdEdits()
    await open()
    await drag('Swim', 4)
    for (const [view, time] of [
      ['3 days', '5:00 to 6:00 PM'],
      ['Agenda', '5:00 PM, 1 hr'],
      ['Day', '5:00 to 6:00 PM'],
    ] as const) {
      await fireEvent.press(screen.getByRole('radio', { name: view }))
      await pass()
      expect(standsAt('Swim', time)).toBe(true)
    }
    await press(/^Next/)
    expect(block('Swim')).toBeNull()
    await press(/^Previous/)
    expect(standsAt('Swim', '5:00 to 6:00 PM')).toBe(true)
  })

  it('opens at its new place while it is saved', async () => {
    holdEdits()
    await open()
    await drag('Swim', 4)
    await press(/^Swim/)

    expect(details('Swim')).toBeOnTheScreen()
    expect(screen.getByText('5:00 to 6:00 PM')).toBeOnTheScreen()
  })

  it('asks in the same modal, once the month picker is closed', async () => {
    const answers = holdEdits()
    await open()
    await drag('Swim', 4)
    await press(/choose a date$/)
    await answers[0]!(OFFLINE)

    expect(screen.getByTestId('month-picker')).toBeOnTheScreen()
    expect(screen.queryByText(/There is no connection/)).toBeNull()
    const [modal, ...others] = modals()
    expect(others).toHaveLength(0)
    await press('Close')
    expect(screen.queryByTestId('month-picker')).toBeNull()
    expect(screen.getByText(/There is no connection/)).toBeOnTheScreen()
    expect(modals()).toEqual([modal])
    expect(modals()[0]).toBe(modal)
  })

  it('asks only once what is open by then is closed, and what was typed stays', async () => {
    const answers = holdEdits()
    await open()
    await drag('Swim', 4)
    await press(/^Read/)
    await press('Edit')
    await type('Novel')
    await answers[0]!(OFFLINE)

    expect(screen.getByDisplayValue('Novel')).toBeOnTheScreen()
    expect(screen.queryByText(/There is no connection/)).toBeNull()
    await type('Read')
    await press('Close')
    await press('Close')
    expect(screen.getByText(/There is no connection/)).toBeOnTheScreen()
  })
})
